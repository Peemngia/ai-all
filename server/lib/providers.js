// Multi-provider AI gateway (ported from AI Hub). Three wire formats cover every provider:
//   openai    -> any OpenAI-compatible /chat/completions (OpenAI, Grok, DeepSeek, Mistral, Groq, OpenRouter, Together, Ollama, ...)
//   anthropic -> Claude Messages API
//   gemini    -> Google Generative Language API
// API keys are stored AES-256-GCM encrypted (sub-key derived from the app master key) and are never sent back to a browser.
const crypto = require('crypto');
const { encrypt, decrypt } = require('./secure-store');

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages', GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/, TYPES = ['openai', 'anthropic', 'gemini'];

// ONE registry for every well-known provider (replaces the former SEED + PRESETS pair that repeated the same ids).
// pricing: free = no payment ever | freemium = free tier with limits, paid beyond | paid = credit/billing required | local = runs on this machine.
// Free-tier claims are what each vendor advertises; they change, so admins can edit pricing / note per provider.
const CATALOG = [
  { id: 'anthropic', name: 'Claude', type: 'anthropic', url: ANTHROPIC_URL, model: 'claude-opus-5-5', pricing: 'paid', site: 'console.anthropic.com', th: 'สมัครที่ console.anthropic.com → Settings → API Keys → Create Key (ต้องเติมเครดิตก่อนเรียกใช้ได้)', en: 'Sign up at console.anthropic.com → Settings → API Keys → Create Key (credit must be added before calls work).' },
  { id: 'openai', name: 'ChatGPT', type: 'openai', url: 'https://api.openai.com/v1/chat/completions', model: 'gpt-5', pricing: 'paid', site: 'platform.openai.com/api-keys', th: 'เข้า platform.openai.com → API keys → Create new secret key (ต้องเติมเครดิตใน Billing)', en: 'Open platform.openai.com → API keys → Create new secret key (add credit under Billing).' },
  { id: 'gemini', name: 'Gemini', type: 'gemini', url: '', model: 'gemini-2.5-pro', pricing: 'freemium', site: 'aistudio.google.com/apikey', th: 'เข้า Google AI Studio → Get API key → Create API key (มีโควตาฟรี) ช่อง URL ไม่ต้องใส่', en: 'Open Google AI Studio → Get API key → Create API key (free quota available). The URL field can stay empty.' },
  { id: 'xai', name: 'Grok', type: 'openai', url: 'https://api.x.ai/v1/chat/completions', model: 'grok-4', pricing: 'paid', site: 'console.x.ai', th: 'เข้า console.x.ai → API Keys → Create (ต้องเติมเครดิต)', en: 'Open console.x.ai → API Keys → Create (credit required).' },
  { id: 'deepseek', name: 'DeepSeek', type: 'openai', url: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat', pricing: 'paid', site: 'platform.deepseek.com/api_keys', th: 'เข้า platform.deepseek.com → API keys → Create (ราคาถูก ต้องเติมเงินเล็กน้อย)', en: 'Open platform.deepseek.com → API keys → Create (cheap, small top-up needed).' },
  { id: 'mistral', name: 'Mistral', type: 'openai', url: 'https://api.mistral.ai/v1/chat/completions', model: 'mistral-large-latest', pricing: 'freemium', site: 'console.mistral.ai/api-keys', th: 'เข้า console.mistral.ai → API Keys → Create new key (มีแพ็กทดลองแบบจำกัดอัตรา)', en: 'Open console.mistral.ai → API Keys → Create new key (a rate-limited experiment tier exists).' },
  { id: 'groq', name: 'Groq (Llama)', type: 'openai', url: 'https://api.groq.com/openai/v1/chat/completions', model: 'llama-3.3-70b-versatile', pricing: 'freemium', site: 'console.groq.com/keys', th: 'เข้า console.groq.com → API Keys → Create (มีแพ็กฟรี เร็วมาก)', en: 'Open console.groq.com → API Keys → Create (free tier, very fast).' },
  { id: 'openrouter', name: 'OpenRouter', type: 'openai', url: 'https://openrouter.ai/api/v1/chat/completions', model: 'openrouter/auto', pricing: 'freemium', site: 'openrouter.ai/keys', th: 'เข้า openrouter.ai → Keys → Create Key มีโมเดลฟรีหลายตัว (ลงท้าย :free) และเลือกโมเดลอื่นได้เยอะที่สุดผ่านปุ่มเลือกโมเดล', en: 'Open openrouter.ai → Keys → Create Key. Several models are free (suffix :free) and the model picker lists hundreds more.' },
  { id: 'together', name: 'Together', type: 'openai', url: 'https://api.together.xyz/v1/chat/completions', model: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', pricing: 'paid', site: 'api.together.ai', th: 'เข้า api.together.ai → Settings → API Keys', en: 'Open api.together.ai → Settings → API Keys.' },
  { id: 'oxalpha', name: 'OX Alpha', type: 'openai', url: 'https://api.aimlapi.com/v1/chat/completions', model: 'stealth/ox-alpha', pricing: 'paid', site: 'aimlapi.com', th: 'OX Alpha เรียกผ่าน AI/ML API: สมัครที่ aimlapi.com → Dashboard → สร้าง API key แล้วเปิดใช้งาน key หรือใช้ผ่าน OpenRouter โดยเลือกโมเดล stealth/ox-alpha', en: 'OX Alpha is served by AI/ML API: sign up at aimlapi.com → Dashboard → create and activate an API key, or reach it through OpenRouter with model stealth/ox-alpha.' },
  { id: 'ollama', name: 'Ollama (local)', type: 'openai', url: 'http://localhost:11434/v1/chat/completions', model: 'llama3.2', pricing: 'local', needs_key: 0, enabled: 0, site: 'ollama.com', th: 'ติดตั้ง Ollama ในเครื่อง (ฟรี, ไม่ต้องใช้คีย์) รัน `ollama pull llama3.2` แล้วเปิดใช้ผู้ให้บริการนี้', en: 'Install Ollama on this machine (free, no key). Run `ollama pull llama3.2`, then enable this provider.' },
];
const PRICING = ['free', 'freemium', 'paid', 'local'], MANUAL = ['', 'maintenance', 'down'];
// Legacy tuple shape kept for the importer / quick-setup: [id, name, type, url, model, {needs_key, enabled}?]
const SEED = CATALOG.map(c => [c.id, c.name, c.type, c.url, c.model, ...(c.needs_key === 0 ? [{ needs_key: 0, enabled: c.enabled ?? 0 }] : [])]);

// Fallback model suggestions when the provider cannot be queried.
const SUG = {
  anthropic: ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-4-1', 'claude-sonnet-4-5', 'claude-haiku-4-5'],
  openai: ['gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'gpt-4o-mini', 'o3', 'o4-mini'],
  gemini: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'],
  xai: ['grok-4', 'grok-4-fast', 'grok-3', 'grok-3-mini'],
  deepseek: ['deepseek-chat', 'deepseek-reasoner'],
  mistral: ['mistral-large-latest', 'mistral-medium-latest', 'mistral-small-latest', 'codestral-latest'],
  groq: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3-32b'],
  openrouter: ['openrouter/auto', 'stealth/ox-alpha', 'anthropic/claude-sonnet-4.5', 'openai/gpt-5', 'google/gemini-2.5-pro', 'deepseek/deepseek-chat', 'meta-llama/llama-3.3-70b-instruct'],
  together: ['meta-llama/Llama-3.3-70B-Instruct-Turbo', 'deepseek-ai/DeepSeek-V3', 'Qwen/Qwen2.5-72B-Instruct-Turbo'],
  oxalpha: ['stealth/ox-alpha'], ollama: ['llama3.2', 'qwen2.5', 'llava', 'qwen2.5-coder'],
};

// ---- key vault -------------------------------------------------------------------------------------
const sub = master => crypto.createHmac('sha256', master).update('ai-provider-keys/v1').digest();
const seal = (master, plain, id) => plain ? encrypt(Buffer.from(plain, 'utf8'), sub(master), 'provider:' + id).toString('base64') : '';
const unseal = (master, blob, id) => { if (!blob) return ''; try { return decrypt(Buffer.from(blob, 'base64'), sub(master), 'provider:' + id).toString('utf8'); } catch { return ''; } };
const hint = k => k ? '••••' + k.slice(-4) : '';

// ---- url / model hygiene ---------------------------------------------------------------------------
function normUrl(type, url) {
  url = String(url || '').trim().replace(/\/+$/, ''); if (!url) return '';
  if (!/^https?:\/\/[^\s/]+/i.test(url)) throw Object.assign(new Error('url must start with http:// or https://'), { status: 400 });
  if (type === 'openai' && !/\/chat\/completions$/.test(url)) url += '/chat/completions';
  if (type === 'anthropic' && !/\/messages$/.test(url)) url = url.replace(/\/v1$/, '') + '/v1/messages';
  return url;
}
const cleanModel = m => String(m || '').trim().slice(0, 120);
const modelOk = (type, m) => type === 'gemini' ? /^[A-Za-z0-9._-]{1,120}$/.test(m) : /^[\w.:/@+\- ]{1,120}$/.test(m);

// ---- message conversion (internal msg: {role, content, imgs:[{mime,data}], files:[{name,mime,data}]}) ----
const nAtt = m => (m.imgs || []).length + (m.files || []).length;
const cvO = m => nAtt(m) ? { role: m.role, content: [{ type: 'text', text: m.content || ' ' }, ...(m.imgs || []).map(x => ({ type: 'image_url', image_url: { url: `data:${x.mime};base64,${x.data}` } })), ...(m.files || []).map(x => ({ type: 'file', file: { filename: x.name, file_data: 'data:application/pdf;base64,' + x.data } }))] } : { role: m.role, content: m.content };
const cvA = m => nAtt(m) ? { role: m.role, content: [...(m.imgs || []).map(x => ({ type: 'image', source: { type: 'base64', media_type: x.mime, data: x.data } })), ...(m.files || []).map(x => ({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: x.data } })), { type: 'text', text: m.content || ' ' }] } : { role: m.role, content: m.content };
const cvG = m => [{ text: m.content || ' ' }, ...(m.imgs || []).map(x => ({ inlineData: { mimeType: x.mime, data: x.data } })), ...(m.files || []).map(x => ({ inlineData: { mimeType: 'application/pdf', data: x.data } }))];

const redact = (text, key) => key && key.length > 8 ? String(text).split(key).join('***') : String(text);
const upstreamErr = (status, text, key) => {
  let t = String(text || ''); try { const j = JSON.parse(t); t = j.error?.message || (typeof j.error === 'string' ? j.error : '') || j.message || t; } catch { /* plain text body */ }
  t = redact(t, key);
  return Object.assign(new Error(`HTTP ${status}: ${t.slice(0, 300)}`), { upstream: status });
};

function request(p, key, o) {
  const temp = typeof o.temperature === 'number' && o.temperature >= 0 ? o.temperature : undefined, h = { 'content-type': 'application/json' }; let url = p.url, body;
  if (p.type === 'anthropic') { url = url || ANTHROPIC_URL; h['x-api-key'] = key; h['anthropic-version'] = '2023-06-01'; body = { model: o.model, max_tokens: o.maxTokens || 8192, stream: true, system: o.system || undefined, messages: o.msgs.map(cvA), temperature: temp }; }
  else if (p.type === 'gemini') { url = `${(p.url || GEMINI_BASE).replace(/\/+$/, '')}/models/${encodeURIComponent(o.model)}:streamGenerateContent?alt=sse`; h['x-goog-api-key'] = key; body = { contents: o.msgs.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: cvG(m) })), systemInstruction: o.system ? { parts: [{ text: o.system }] } : undefined, generationConfig: { temperature: temp, maxOutputTokens: o.maxTokens || undefined } }; }
  else { if (key) h.authorization = 'Bearer ' + key; body = { model: o.model, stream: true, temperature: temp, messages: [o.system ? { role: 'system', content: o.system } : null, ...o.msgs.map(cvO)].filter(Boolean) }; }
  return { url, headers: h, body, temp };
}

// Streams the reply through onText(chunk). Resolves when the provider finishes; rejects with a readable Error.
// `signal` = caller abort (user pressed stop). idleMs = abort when the upstream goes silent for that long.
async function streamChat(p, key, o) {
  if (p.needs_key && !key) throw new Error('no API key set for ' + p.name);
  if (!p.url && p.type !== 'gemini') throw new Error('no URL set for ' + p.name);
  const doFetch = o.fetch || fetch, ctl = new AbortController(), idleMs = o.idleMs || 60000; let idle;
  const bump = () => { clearTimeout(idle); idle = setTimeout(() => ctl.abort(new Error('upstream timed out (no data for ' + Math.round(idleMs / 1000) + ' s)')), idleMs); };
  const relay = () => ctl.abort(o.signal.reason); if (o.signal) { if (o.signal.aborted) throw o.signal.reason || new Error('aborted'); o.signal.addEventListener('abort', relay, { once: true }); }
  try {
    bump(); let q = request(p, key, o), r = await doFetch(q.url, { method: 'POST', headers: q.headers, body: JSON.stringify(q.body), signal: ctl.signal });
    if (!r.ok) {
      const txt = await r.text();
      if (r.status === 400 && q.temp !== undefined && /temperature/i.test(txt)) { // e.g. models that only accept the default temperature
        q = request(p, key, { ...o, temperature: -1 }); r = await doFetch(q.url, { method: 'POST', headers: q.headers, body: JSON.stringify(q.body), signal: ctl.signal });
        if (!r.ok) throw upstreamErr(r.status, await r.text(), key);
      } else throw upstreamErr(r.status, txt, key);
    }
    const rd = r.body.getReader(), dc = new TextDecoder(); let buf = '';
    for (;;) {
      const { done, value } = await rd.read(); if (done) break; bump(); buf += dc.decode(value, { stream: true }); let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line.startsWith('data:')) continue;
        const d = line.slice(5).trim(); if (!d || d === '[DONE]') continue; let j; try { j = JSON.parse(d); } catch { continue; }
        if (j.error) throw new Error(String(j.error.message || j.error).slice(0, 300));
        if (p.type === 'anthropic' && j.type === 'error') throw new Error(String(j.error?.message || 'provider error').slice(0, 300));
        if (p.type === 'gemini' && j.promptFeedback?.blockReason && !j.candidates?.length) throw new Error('blocked by provider: ' + j.promptFeedback.blockReason);
        const t = p.type === 'anthropic' ? j.delta?.text : p.type === 'gemini' ? j.candidates?.[0]?.content?.parts?.map(x => x.text || '').join('') : j.choices?.[0]?.delta?.content;
        if (t) o.onText(t);
      }
    }
  } catch (e) { if (o.signal?.aborted) throw o.signal.reason || e; if (ctl.signal.aborted && ctl.signal.reason instanceof Error) throw ctl.signal.reason; throw e; }
  finally { clearTimeout(idle); o.signal?.removeEventListener('abort', relay); }
}

// Live model list (cached by the caller). Falls back to suggestions and says why.
async function listModels(p, key, { fetch: doFetch = fetch, timeoutMs = 15000 } = {}) {
  const sug = [...new Set([p.model, ...(SUG[p.id] || [])])].filter(Boolean), apiFree = new Set(); let list, note = '';
  try {
    if (p.needs_key && !key) throw new Error('no API key set'); let url, h = {};
    if (p.type === 'gemini') { url = `${(p.url || GEMINI_BASE).replace(/\/+$/, '')}/models?pageSize=200`; h = { 'x-goog-api-key': key }; }
    else if (p.type === 'anthropic') { url = (p.url || ANTHROPIC_URL).replace(/\/messages.*$/, '/models') + '?limit=100'; h = { 'x-api-key': key, 'anthropic-version': '2023-06-01' }; }
    else { if (!p.url) throw new Error('no URL set'); url = p.url.replace(/\/chat\/completions.*$/, '/models'); if (key) h = { authorization: 'Bearer ' + key }; }
    const r = await doFetch(url, { headers: h, signal: AbortSignal.timeout(timeoutMs) }), j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error?.message || 'HTTP ' + r.status);
    list = p.type === 'gemini' ? (j.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent')).map(m => m.name.replace(/^models\//, '')) : (j.data || j.models || []).map(m => m.id || m.name);
    list = list.filter(Boolean); const f = list.filter(x => !/embed|tts|whisper|dall-e|moderation|transcribe|rerank/i.test(x)); if (f.length) list = f; if (!list.length) throw new Error('empty model list');
    if (p.type === 'openai') for (const m of (j.data || [])) { const pr = m && m.pricing; if (m && m.id && pr && pr.prompt != null && pr.completion != null && Number(pr.prompt) === 0 && Number(pr.completion) === 0) apiFree.add(m.id); }
  } catch (e) { note = redact(e.message || e, key).slice(0, 200); list = sug; }
  return { list: [...new Set(list)].sort(), live: !note, note, api_free: [...apiFree] };
}

// ---- pricing label of one model: admin rule > provider kind > what the API says > suffix ":free" ------------------
// Returns 'free' | 'limited' (free tier with limits) | 'paid'
function modelPricing(p, id, { rule = '', apiFree = [] } = {}) {
  if (rule === 'free' || rule === 'paid' || rule === 'limited') return rule;
  if (p.pricing === 'local' || p.pricing === 'free') return 'free';
  if (/:free$/i.test(id) || apiFree.includes(id)) return 'free';
  return p.pricing === 'freemium' ? 'limited' : 'paid';
}

// ---- registry ---------------------------------------------------------------------------------------
class Providers {
  constructor(db, S, masterKey) { this.db = db; this.S = S; this.master = masterKey; this.modelCache = new Map(); }
  seed() {
    const ins = this.db.prepare('INSERT OR IGNORE INTO ai_providers(id,name,type,url,model,needs_key,enabled,sort,pricing,site) VALUES(?,?,?,?,?,?,?,?,?,?)');
    CATALOG.forEach((c, i) => ins.run(c.id, c.name, c.type, c.url, c.model, c.needs_key ?? 1, c.enabled ?? 1, i, c.pricing, c.site));
    for (const c of CATALOG) this.db.prepare("UPDATE ai_providers SET site=? WHERE id=? AND site=''").run(c.site, c.id);
  }
  // The pre-merge single backend (ai.provider_url / ai.api_key) stays available as the virtual provider "default".
  legacy() {
    const url = this.S.get('ai.provider_url'); if (!url) return null;
    return { id: 'default', name: 'Default AI', type: 'openai', url: normUrl('openai', url), model: this.S.get('ai.default_model'), needs_key: 0, enabled: 1, admin_only: 0, sort: -1, api_key: '', _key: this.S.get('ai.api_key') || '', pricing: 'paid', free_note: '', site: '', status: 'unknown', manual_status: '', status_note: '', last_checked: null, last_ms: null, last_error: null, last_models: null };
  }
  row(id) { return id === 'default' ? this.legacy() : this.db.prepare('SELECT * FROM ai_providers WHERE id=?').get(id) || null; }
  all() { const l = this.legacy(); return [...(l ? [l] : []), ...this.db.prepare('SELECT * FROM ai_providers ORDER BY sort,id').all()]; }
  key(p) { return p._key !== undefined ? p._key : unseal(this.master, p.api_key, p.id); }
  usable(p) { return !!p && !!p.enabled && (p.type === 'gemini' || !!p.url) && (!p.needs_key || !!this.key(p)); }
  visible(p, role) { return this.usable(p) && (!p.admin_only || ['admin', 'super_admin'].includes(role)); }
  // Effective state shown to people: admin override > disabled > no key > automatic probe result.
  state(p) {
    if (p.manual_status) return p.manual_status;
    if (!p.enabled) return 'disabled';
    if (!this.usable(p)) return 'no_key';
    return p.status || 'unknown';
  }
  // available = can a user actually start a chat with it right now (down is only blocked when status.block_down is on).
  available(p) { const s = this.state(p); if (s === 'maintenance' || s === 'disabled' || s === 'no_key') return false; if (s === 'down' && (p.manual_status || this.S.get('status.block_down'))) return false; return true; }
  forUser(role) { return this.all().filter(p => this.visible(p, role)).map(p => ({ id: p.id, name: p.name, model: p.model, pricing: p.pricing, free_note: p.free_note, state: this.state(p), available: this.available(p), ms: p.last_ms, note: p.status_note })); }
  forAdmin(p) {
    const k = this.key(p), c = CATALOG.find(x => x.id === p.id);
    return { id: p.id, name: p.name, type: p.type, url: p.url, model: p.model, needs_key: !!p.needs_key, enabled: !!p.enabled, admin_only: !!p.admin_only, sort: p.sort, has_key: !!k, key_hint: hint(k), key_unreadable: !!p.api_key && !k, usable: this.usable(p), legacy: p.id === 'default',
      pricing: p.pricing, free_note: p.free_note, site: p.site || (c && c.site) || '', manual_status: p.manual_status, status_note: p.status_note, state: this.state(p), status: p.status, last_checked: p.last_checked, last_ms: p.last_ms, last_error: p.last_error, last_models: p.last_models,
      guide: c ? { th: c.th, en: c.en } : null, preset: !!c };
  }
  save(d, { create = false } = {}) {
    const id = String(d.id || '').trim().toLowerCase(), ex = create ? null : this.db.prepare('SELECT * FROM ai_providers WHERE id=?').get(id);
    if (!ID_RE.test(id)) throw Object.assign(new Error('id must be 1-32 chars: a-z 0-9 _ -'), { status: 400 });
    if (create && this.db.prepare('SELECT 1 FROM ai_providers WHERE id=?').get(id)) throw Object.assign(new Error('id already exists'), { status: 409 });
    if (!create && !ex) throw Object.assign(new Error('no such provider'), { status: 404 });
    const type = d.type ?? ex?.type ?? 'openai'; if (!TYPES.includes(type)) throw Object.assign(new Error('type must be openai, anthropic or gemini'), { status: 400 });
    const pricing = d.pricing ?? ex?.pricing ?? 'paid'; if (!PRICING.includes(pricing)) throw Object.assign(new Error('pricing must be one of: ' + PRICING.join(', ')), { status: 400 });
    const manual = d.manual_status ?? ex?.manual_status ?? ''; if (!MANUAL.includes(manual)) throw Object.assign(new Error('manual_status must be empty, maintenance or down'), { status: 400 });
    const name = String(d.name ?? ex?.name ?? id).trim().slice(0, 60) || id, url = d.url !== undefined ? normUrl(type, d.url) : (ex ? normUrl(type, ex.url) : ''), model = d.model !== undefined ? cleanModel(d.model) : (ex?.model || '');
    const freeNote = String(d.free_note ?? ex?.free_note ?? '').trim().slice(0, 160), statusNote = String(d.status_note ?? ex?.status_note ?? '').trim().slice(0, 160), site = String(d.site ?? ex?.site ?? '').trim().replace(/^https?:\/\//i, '').slice(0, 120);
    let key = ex?.api_key || ''; if (typeof d.api_key === 'string' && d.api_key.trim() && !d.api_key.startsWith('••••')) key = seal(this.master, d.api_key.trim(), id); if (d.clear_key) key = '';
    const f = (k, def) => d[k] !== undefined ? (d[k] ? 1 : 0) : (ex ? ex[k] : def), sort = Number.isFinite(+d.sort) && d.sort !== undefined ? Math.trunc(+d.sort) : (ex?.sort ?? 100);
    this.db.prepare('INSERT INTO ai_providers(id,name,type,url,model,api_key,needs_key,enabled,admin_only,sort,pricing,free_note,site,manual_status,status_note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,type=excluded.type,url=excluded.url,model=excluded.model,api_key=excluded.api_key,needs_key=excluded.needs_key,enabled=excluded.enabled,admin_only=excluded.admin_only,sort=excluded.sort,pricing=excluded.pricing,free_note=excluded.free_note,site=excluded.site,manual_status=excluded.manual_status,status_note=excluded.status_note')
      .run(id, name, type, url, model, key, f('needs_key', 1), f('enabled', 1), f('admin_only', 0), sort, pricing, freeNote, site, manual, statusNote);
    this.modelCache.delete(id); return this.row(id);
  }
  remove(id) { this.modelCache.delete(id); this.db.prepare('DELETE FROM provider_health WHERE provider_id=?').run(id); this.db.prepare('DELETE FROM model_rules WHERE provider_id=?').run(id); return this.db.prepare('DELETE FROM ai_providers WHERE id=?').run(id).changes > 0; }
  async models(p, { fetch: f } = {}) {
    const hit = this.modelCache.get(p.id), ttl = this.S.get('ai.models_cache_sec') * 1000; if (hit && Date.now() - hit.t < ttl) return hit.v;
    const v = await listModels(p, this.key(p), { fetch: f }); if (v.live) this.modelCache.set(p.id, { t: Date.now(), v }); return v;
  }
  rules(id) { return Object.fromEntries(this.db.prepare('SELECT model,pricing,hidden FROM model_rules WHERE provider_id=?').all(id).map(r => [r.model, r])); }
  // Model list as shown to a person: hidden models removed (unless admin), each one labelled free / limited / paid.
  async modelsFor(p, role, { fetch: f } = {}) {
    const v = await this.models(p, { fetch: f }), rules = this.rules(p.id), admin = ['admin', 'super_admin'].includes(role), pricing = {}, hidden = [];
    const list = v.list.filter(m => { const r = rules[m]; if (r && r.hidden) { hidden.push(m); return admin; } return true; });
    for (const m of list) pricing[m] = modelPricing(p, m, { rule: (rules[m] || {}).pricing, apiFree: v.api_free });
    return { list, live: v.live, note: v.note, pricing, hidden: admin ? hidden : [], provider_pricing: p.pricing };
  }
  isHidden(id, model) { const r = this.db.prepare('SELECT hidden FROM model_rules WHERE provider_id=? AND model=?').get(id, model); return !!(r && r.hidden); }
}
module.exports = { Providers, streamChat, listModels, normUrl, modelOk, cleanModel, seal, unseal, hint, modelPricing, SEED, CATALOG, SUG, TYPES, PRICING, MANUAL, ID_RE, cvO, cvA, cvG };
