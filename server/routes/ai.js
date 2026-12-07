// AI gateway for end users: provider list, model list, streaming chat (single or compare), conversation management,
// attachments fed to the model, daily quota, prompt log, chat import/export and public read-only share links.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const P = require('../lib/providers'), A = require('../lib/auth'), Smart = require('../lib/smart'), Tools = require('../lib/tools'), Extract = require('../lib/extract');

const E = (status, message) => Object.assign(new Error(message), { status });
const IMG = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }, TEXTX = new Set(['txt', 'md', 'csv', 'srt', 'vtt']);
const NO_BACKEND = 'No AI backend is available. An admin must add an API key (Admin → AI providers) or enable a local server such as Ollama.';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

module.exports = app => {
  const { db, S, route, log } = app, prov = app.providers;
  const body = async (c, limit = S.get('ai.max_request_bytes')) => { const b = await c.raw(limit); try { const v = b.length ? JSON.parse(b) : {}; return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { throw E(400, 'invalid JSON'); } };
  const ownConv = (c, id) => { const r = db.prepare('SELECT * FROM conversations WHERE id=? AND user_id=?').get(+id || 0, c.user.id); if (!r) throw E(404, 'not found'); return r; };
  const touch = id => db.prepare('UPDATE conversations SET updated_at=unixepoch() WHERE id=?').run(id);
  const tx = fn => { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };

  // ---- quota ----
  const startOfDay = () => { const d = new Date(); d.setUTCHours(0, 0, 0, 0); return Math.floor(d / 1000); };
  const quotaFor = u => { if (A.can(u.role, 'admin')) return 0; const r = db.prepare('SELECT daily_quota q FROM users WHERE id=?').get(u.id); const q = r && r.q != null ? r.q : S.get('ai.daily_quota'); return q > 0 ? q : 0; };
  const usedToday = id => db.prepare('SELECT COUNT(*) n FROM ai_log WHERE user_id=? AND ok=1 AND ts>=?').get(id, startOfDay()).n;
  app.quotaInfo = u => ({ limit: quotaFor(u), used: usedToday(u.id) });
  const overQuota = u => { const q = quotaFor(u); return q && usedToday(u.id) >= q ? q : 0; };

  // ---- providers & models ----
  route('GET', '/api/providers', { auth: 'user' }, async c => c.send(200, { providers: prov.forUser(c.user.role), default: S.get('ai.default_provider') }));
  route('POST', '/api/models', { auth: 'user', rate: 'models_per_min' }, async c => {
    const b = await c.json(), p = prov.row(String(b.provider || '')); if (!p || !prov.visible(p, c.user.role)) return c.fail(404, 'unknown or unavailable AI provider');
    c.send(200, await prov.modelsFor(p, c.user.role, { fetch: app.fetchImpl }));
  });

  // ---- conversations ----
  route('GET', '/api/conversations', { auth: 'user' }, async c => {
    const q = String(c.query.q || '').trim().toLowerCase(), rows = db.prepare('SELECT id,title,pinned,created_at,COALESCE(updated_at,created_at) updated_at FROM conversations WHERE user_id=? ORDER BY pinned DESC, COALESCE(updated_at,created_at) DESC, id DESC LIMIT 1000').all(c.user.id);
    // search matches the title OR any message text of that chat (like claude.ai history search)
    const hit = q ? new Set(db.prepare("SELECT DISTINCT m.conversation_id id FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.user_id=? AND LOWER(m.content) LIKE ? ESCAPE '\\'").all(c.user.id, '%' + q.replace(/[\\%_]/g, m => '\\' + m) + '%').map(r => r.id)) : null;
    c.send(200, rows.filter(r => !q || r.title.toLowerCase().includes(q) || hit.has(r.id)).map(r => ({ ...r, pinned: !!r.pinned })));
  });
  route('DELETE', '/api/conversations', { auth: 'user', rate: 'admin_per_min' }, async c => { // wipe my whole history; ?all=1 guards against accidental calls
    if (c.query.all !== '1') return c.fail(400, 'add ?all=1 to confirm'); const n = db.prepare('DELETE FROM conversations WHERE user_id=?').run(c.user.id).changes; log(c.user, 'chats_delete_all', String(n), c.ip); c.send(200, { deleted: Number(n) });
  });
  route('POST', '/api/conversations', { auth: 'user' }, async c => {
    const b = await c.json(); if (db.prepare('SELECT COUNT(*) n FROM conversations WHERE user_id=?').get(c.user.id).n >= S.get('ai.max_chats_per_user')) return c.fail(400, 'chat limit reached: delete some chats first');
    const r = db.prepare('INSERT INTO conversations(user_id,title,updated_at) VALUES(?,?,unixepoch())').run(c.user.id, String(b.title || 'New chat').trim().slice(0, 80) || 'New chat'); c.send(201, { id: Number(r.lastInsertRowid) });
  });
  route('GET', '/api/conversations/:id', { auth: 'user' }, async c => {
    const cv = ownConv(c, c.params.id), msgs = db.prepare('SELECT m.id,m.role,m.content,m.attachments,m.docs,m.provider,m.model,m.grp,m.err,m.ts,m.trace,(SELECT rating FROM message_feedback f WHERE f.message_id=m.id AND f.user_id=?) rating FROM messages m WHERE m.conversation_id=? ORDER BY m.id').all(c.user.id, cv.id);
    c.send(200, { id: cv.id, title: cv.title, pinned: !!cv.pinned, created_at: cv.created_at, messages: msgs.map(m => ({ ...m, trace: m.trace ? JSON.parse(m.trace) : null, docs: m.docs ? JSON.parse(m.docs).map(d => ({ name: d.name, chars: d.text.length })) : null })) });
  });
  route('PATCH', '/api/conversations/:id', { auth: 'user' }, async c => {
    const cv = ownConv(c, c.params.id), b = await c.json();
    if (b.title !== undefined) { const t = String(b.title).trim().slice(0, 80); if (!t) return c.fail(400, 'title required'); db.prepare('UPDATE conversations SET title=? WHERE id=?').run(t, cv.id); }
    if (b.pinned !== undefined) db.prepare('UPDATE conversations SET pinned=? WHERE id=?').run(b.pinned ? 1 : 0, cv.id); c.send(200, { ok: true });
  });
  route('DELETE', '/api/conversations/:id', { auth: 'user' }, async c => { db.prepare('DELETE FROM conversations WHERE id=? AND user_id=?').run(+c.params.id || 0, c.user.id); c.send(200, { ok: true }); });
  route('POST', '/api/conversations/:id/clear', { auth: 'user' }, async c => { const cv = ownConv(c, c.params.id); db.prepare('DELETE FROM messages WHERE conversation_id=?').run(cv.id); db.prepare('UPDATE conversations SET summary=NULL,summary_upto=NULL WHERE id=?').run(cv.id); c.send(200, { ok: true }); });
  route('DELETE', '/api/conversations/:id/messages/:mid', { auth: 'user' }, async c => { const cv = ownConv(c, c.params.id); db.prepare('DELETE FROM messages WHERE id=? AND conversation_id=?').run(+c.params.mid || 0, cv.id); db.prepare('UPDATE conversations SET summary=NULL,summary_upto=NULL WHERE id=?').run(cv.id); c.send(200, { ok: true }); });
  // Edit & resend: drop everything after message `after` and (optionally) rewrite that user message.
  route('POST', '/api/conversations/:id/truncate', { auth: 'user' }, async c => {
    const cv = ownConv(c, c.params.id), b = await body(c, 8e6), m = db.prepare('SELECT id,role FROM messages WHERE id=? AND conversation_id=?').get(+b.after || 0, cv.id); if (!m) return c.fail(404, 'message not found');
    tx(() => { db.prepare('DELETE FROM messages WHERE conversation_id=? AND id>?').run(cv.id, m.id); if (b.content !== undefined) { if (m.role !== 'user') throw E(400, 'only user messages can be edited'); const t = String(b.content).trim().slice(0, S.get('ai.max_message_chars')); if (!t) throw E(400, 'empty message'); db.prepare('UPDATE messages SET content=? WHERE id=?').run(t, m.id); } });
    db.prepare('UPDATE conversations SET summary=NULL,summary_upto=NULL WHERE id=?').run(cv.id); touch(cv.id); c.send(200, { ok: true });
  });

  // ---- attachments ----
  const uploadOf = (u, id) => /^[a-f0-9]{32}$/.test(String(id)) && db.prepare("SELECT * FROM uploads WHERE id=? AND user_id=? AND status='complete' AND deleted_at IS NULL").get(id, u.id);
  const extOf = n => path.extname(n).slice(1).toLowerCase();
  const kindOf = n => IMG[extOf(n)] ? 'image' : extOf(n) === 'pdf' ? 'pdf' : TEXTX.has(extOf(n)) ? 'text' : 'other';
  const cleanDocs = (docs, room) => (Array.isArray(docs) ? docs : []).slice(0, Math.max(0, room)).filter(d => d && typeof d.text === 'string').map(d => ({ name: String(d.name || 'file.txt').replace(/[\u0000-\u001f<>"|?*]/g, '_').slice(0, 150), text: d.text.slice(0, S.get('ai.max_text_chars')) }));
  function addUserMessage(c, cid, b) {
    if (!S.get('flag.chat')) throw E(403, 'chat disabled');
    const limit = overQuota(c.user); if (limit) throw E(429, `daily quota reached (${limit} messages)`);
    const text = String(b.content ?? b.message ?? '').trim().slice(0, S.get('ai.max_message_chars')), max = S.get('ai.max_attachments');
    const ids = [...new Set(Array.isArray(b.attachments) ? b.attachments : [])].slice(0, max), atts = ids.map(id => uploadOf(c.user, id)).filter(Boolean).map(u => ({ id: u.id, name: u.filename, size: u.size, kind: kindOf(u.filename) })), docs = cleanDocs(b.docs, max - atts.length);
    if (!text && !atts.length && !docs.length) throw E(400, 'empty message');
    if ((atts.length || docs.length) && !S.get('ai.allow_attachments')) throw E(403, 'attachments are disabled by the administrator');
    if (atts.filter(a => a.kind === 'image').length > S.get('ai.max_images')) throw E(400, `at most ${S.get('ai.max_images')} images per message`);
    const id = tx(() => { const r = db.prepare('INSERT INTO messages(conversation_id,role,content,attachments,docs) VALUES(?,?,?,?,?)').run(cid, 'user', text, atts.length ? JSON.stringify(atts) : null, docs.length ? JSON.stringify(docs) : null), id = Number(r.lastInsertRowid); db.prepare('UPDATE messages SET grp=? WHERE id=?').run(String(id), id); return id; });
    const cv = db.prepare('SELECT title FROM conversations WHERE id=?').get(cid); if (cv && cv.title === 'New chat' && S.get('ai.title_from_first_message') && text) db.prepare('UPDATE conversations SET title=? WHERE id=?').run(text.replace(/\s+/g, ' ').slice(0, 60), cid);
    touch(cid); return { id, grp: String(id) };
  }
  route('POST', '/api/conversations/:id/messages', { auth: 'user', rate: 'chat_per_min' }, async c => { const cv = ownConv(c, c.params.id); try { c.send(201, addUserMessage(c, cv.id, await body(c))); } catch (e) { if (e.status) return c.fail(e.status, e.message); throw e; } });

  // Turns the stored conversation (up to the target user message) into provider messages. Only the newest N user turns carry file bytes.
  // Rolling summary: once enough old messages have fallen out of the history window, fold them into conversations.summary
  async function maybeSummarize(p, model, cid, target) {
    if (!S.get('ai.summarize_long_chats')) return; const hist = Math.max(1, S.get('ai.history_messages')), cv = db.prepare('SELECT summary,summary_upto FROM conversations WHERE id=?').get(cid); if (!cv) return;
    const rows = db.prepare("SELECT id,role,content FROM messages WHERE conversation_id=? AND id<=? AND content<>'' AND err IS NULL ORDER BY id").all(cid, target.id), older = rows.slice(0, Math.max(0, rows.length - hist)), fresh = older.filter(r => r.id > (cv.summary_upto || 0));
    if (fresh.length < S.get('ai.summary_extra')) return;
    const text = fresh.map(r => `${r.role === 'user' ? 'User' : 'Assistant'}: ${r.content.slice(0, 1500)}`).join('\n').slice(0, 24000); let sum = '';
    await P.streamChat(p, prov.key(p), { model, system: '', temperature: -1, maxTokens: 700, idleMs: S.get('ai.timeout_ms'), fetch: app.fetchImpl, msgs: [{ role: 'user', content: `Update the running summary of a conversation. Keep the user's goals, decisions, facts, preferences, names, numbers, file names, code identifiers and open tasks. At most 350 words. Output only the summary.\n\nPrevious summary:\n${cv.summary || '(none)'}\n\nNew messages to fold in:\n${text}` }], onText: t => { sum += t; } });
    sum = sum.trim().slice(0, 4000); if (sum.length > 20) db.prepare('UPDATE conversations SET summary=?,summary_upto=? WHERE id=?').run(sum, older.at(-1).id, cid);
  }
  async function buildHistory(user, cid, target, provId) {
    const rows = db.prepare('SELECT id,role,content,attachments,docs,provider,err FROM messages WHERE conversation_id=? ORDER BY id').all(cid), turns = []; let cur = null;
    for (const r of rows) { if (r.role === 'user') { if (r.id > target.id) break; cur = { u: r, a: [] }; turns.push(cur); } else if (cur && !r.err && r.content) cur.a.push(r); }
    const keepData = new Set(turns.filter(t => t.u.attachments).slice(-S.get('ai.recent_files_with_data')).map(t => t.u.id)), msgs = [];
    for (const [i, t] of turns.entries()) {
      let text = t.u.content || ''; const imgs = [], files = [], notes = [];
      for (const d of t.u.docs ? JSON.parse(t.u.docs) : []) text += `\n\n[file: ${d.name}]\n${d.text}`;
      for (const a of t.u.attachments ? JSON.parse(t.u.attachments) : []) {
        const u = uploadOf(user, a.id), k = kindOf(a.name); if (!u || !u.path || !app.inRoots(u.path)) { notes.push(`${a.name} (no longer available)`); continue; }
        if (!keepData.has(t.u.id)) { notes.push(`${a.name} (attached earlier in this chat; call the read_file tool with name "${a.name}" if you need its content again)`); continue; }
        const e = Extract.ext(a.name), clip = (x, what) => `${x.text}${x.truncated ? `\n[... truncated: showing ${what === 'bytes' ? Buffer.byteLength(x.text) : x.text.length} of ${x.total} ${what === 'bytes' ? 'bytes' : 'characters'}. Call the read_file tool with name "${a.name}" and offset ${what === 'bytes' ? Buffer.byteLength(x.text) : x.text.length} to continue reading.]` : ''}`;
        if (Extract.IMG_NATIVE[e]) { if (u.size <= S.get('ai.max_image_bytes')) imgs.push({ mime: Extract.IMG_NATIVE[e], data: (await fs.promises.readFile(u.path)).toString('base64') }); else notes.push(`${a.name} (image too large: ${u.size} bytes)`); continue; }
        if (e === 'pdf' && u.size <= S.get('ai.max_pdf_bytes')) { files.push({ name: a.name, mime: 'application/pdf', data: (await fs.promises.readFile(u.path)).toString('base64') }); continue; }
        if (!S.get('ai.extract_files') && k !== 'text') { notes.push(`${a.name} (type not readable by the model)`); continue; }
        const x = await Extract.extract(u.path, a.name, { maxChars: S.get('ai.max_text_chars'), frames: S.get('ai.video_frames') });
        for (const im of x.imgs) imgs.push({ mime: im.mime, data: im.data });
        if (x.text) text += `\n\n[file: ${a.name}${x.kind !== 'text' ? ` - ${x.kind}` : ''}]\n${clip(x, x.byteBased ? 'bytes' : 'chars')}`;
        if (x.notes.length) text += `\n[note about ${a.name}: ${x.notes.join('; ')}]`;
        if (!x.text && !x.imgs.length) notes.push(`${a.name} (nothing readable)`);
      }
      if (notes.length) text += `\n\n[attachments not sent: ${notes.join('; ')}]`;
      msgs.push({ role: 'user', content: text.slice(0, S.get('ai.max_message_chars')), imgs, files });
      if (i < turns.length - 1) { const best = t.a.find(x => x.provider === provId) || t.a[0]; if (best) msgs.push({ role: 'assistant', content: best.content.slice(0, S.get('ai.max_message_chars')) }); }
    }
    let out = msgs.slice(-Math.max(1, S.get('ai.history_messages'))); while (out.length > 1 && out[0].role !== 'user') out.shift(); return out;
  }

  // Keeps a copy of attachments next to the prompt log so admins can still open them after the user deletes the file.
  function keepCopies(atts) {
    const dir = path.join(app.dataDir, 'ai-attachments'), out = [];
    for (const a of atts) {
      const u = db.prepare('SELECT * FROM uploads WHERE id=?').get(a.id); let ref = null;
      try { if (u && u.path && u.sha256 && app.inRoots(u.path) && u.size <= S.get('ai.keep_file_max_bytes')) { ref = `${u.sha256}.${extOf(a.name) || 'bin'}`; fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); const dst = path.join(dir, ref); if (!fs.existsSync(dst)) fs.copyFileSync(u.path, dst); else fs.utimesSync(dst, new Date(), new Date()); } } catch { ref = null; }
      out.push({ name: a.name, size: a.size, ref });
    } return out;
  }

  route('POST', '/api/chat', { auth: 'user', rate: 'chat_per_min' }, async c => {
    if (!S.get('flag.chat')) return c.fail(403, 'chat disabled');
    const b = await body(c), user = c.user; let cid = +b.conversation_id || 0, replaceId = +b.replace || 0, target;
    try {
      if (cid) ownConv(c, cid);
      if (!b.regen && !replaceId) { // legacy / API one-step: create the conversation if needed, store the user message, answer it
        if (!cid) cid = Number(db.prepare('INSERT INTO conversations(user_id,title,updated_at) VALUES(?,?,unixepoch())').run(user.id, 'New chat').lastInsertRowid);
        addUserMessage(c, cid, { content: b.message, attachments: b.attachments, docs: b.docs });
      } else if (!cid) throw E(400, 'conversation_id required');
      const qLimit = overQuota(user); if (qLimit) throw E(429, `daily quota reached (${qLimit} messages)`);
      if (replaceId) { const m = db.prepare("SELECT id FROM messages WHERE id=? AND conversation_id=? AND role='assistant'").get(replaceId, cid); if (!m) throw E(404, 'message not found'); target = db.prepare("SELECT * FROM messages WHERE conversation_id=? AND role='user' AND id<? ORDER BY id DESC LIMIT 1").get(cid, replaceId); }
      else target = b.group ? db.prepare("SELECT * FROM messages WHERE conversation_id=? AND role='user' AND grp=? ORDER BY id DESC LIMIT 1").get(cid, String(b.group)) : db.prepare("SELECT * FROM messages WHERE conversation_id=? AND role='user' ORDER BY id DESC LIMIT 1").get(cid);
      if (!target) throw E(400, 'no user message to answer');
    } catch (e) { if (e.status) return c.fail(e.status, e.message); throw e; }

    // provider + model
    const want = String(b.provider || '').trim(); let p = null;
    if (want) { p = prov.row(want); if (!p || !prov.visible(p, user.role)) return c.fail(404, 'unknown or unavailable AI provider'); }
    else { const def = S.get('ai.default_provider'), d = def && prov.row(def); p = d && prov.visible(d, user.role) ? d : prov.all().find(x => prov.visible(x, user.role)) || null; }
    if (p && !prov.available(p)) return c.fail(503, prov.state(p) === 'maintenance' && p.status_note ? p.status_note : 'this AI is currently unavailable (' + prov.state(p) + ')');
    let model = P.cleanModel(b.model); const map = S.get('ai.model_map') || {};
    if (!S.get('ai.allow_model_choice')) model = ''; else if (p && !p.needs_key && map[model]) model = map[model];
    model = model || (p && p.model) || S.get('ai.default_model'); if (p && !P.modelOk(p.type, model)) return c.fail(400, 'invalid model name');
    if (p && p.id !== 'default' && !A.can(user.role, 'admin') && prov.isHidden(p.id, model)) return c.fail(403, 'this model is not available');

    // reply slot (reused in place when regenerating) + prompt
    const grp = target.grp || String(target.id); let mid;
    if (replaceId) { mid = replaceId; db.prepare('UPDATE messages SET content=?,err=NULL,provider=?,model=?,grp=? WHERE id=?').run('', p ? p.id : null, model, grp, mid); }
    else mid = Number(db.prepare("INSERT INTO messages(conversation_id,role,content,provider,model,grp) VALUES(?,'assistant','',?,?,?)").run(cid, p ? p.id : null, model, grp).lastInsertRowid);
    const instr = (db.prepare('SELECT instructions FROM users WHERE id=?').get(user.id) || {}).instructions || '', mems = S.get('ai.memory_enabled') ? db.prepare('SELECT fact FROM user_memory WHERE user_id=? ORDER BY id DESC LIMIT ?').all(user.id, S.get('ai.memory_max')).map(r => r.fact).reverse() : [];
    const buildSystem = summary => Smart.build({ S, user, b, instructions: instr, memories: mems, summary }); let system = buildSystem('');
    const tIn = b.temperature, temperature = tIn === '' || tIn == null || !Number.isFinite(+tIn) ? S.get('ai.temperature') : Math.min(2, Math.max(0, +tIn));
    const wantStream = !!b.stream && S.get('ai.stream'), ac = new AbortController(); let finished = false;
    c.res.on('close', () => { if (!finished) ac.abort(new Error('stopped by user')); });
    const send = o => { if (wantStream && !c.res.writableEnded) c.res.write('data: ' + JSON.stringify(o) + '\n\n'); };
    if (wantStream) { c.res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' }); send({ type: 'meta', conversation_id: cid, message_id: mid, group: grp, provider: p ? p.id : null, model }); }

    const t0 = Date.now(); let out = '', err = '', stopped = false, msgs = [], trace = [];
    try {
      if (!p) throw new Error(NO_BACKEND);
      msgs = await buildHistory(user, cid, target, p.id);
      const key = prov.key(p), base = { model, temperature, maxTokens: S.get('ai.max_tokens'), idleMs: S.get('ai.timeout_ms'), signal: ac.signal, fetch: app.fetchImpl };
      await maybeSummarize(p, model, cid, target).catch(e => console.error('summary:', e.message));
      const cv = db.prepare('SELECT summary,summary_upto FROM conversations WHERE id=?').get(cid);
      system = buildSystem(cv && cv.summary_upto ? cv.summary : '');
      let work = msgs.slice();
      // 1) optional planning pass (deep mode): private analysis first, streamed to the page as "thinking", then used for the real answer
      if (b.deep && S.get('ai.deep_enabled') && S.get('ai.deep_plan') && work.length) {
        let plan = ''; send({ type: 'thinking_start' }); const last = work[work.length - 1];
        await P.streamChat(p, key, { ...base, system, maxTokens: S.get('ai.deep_think_tokens'), msgs: [...work.slice(0, -1), { ...last, content: last.content + '\n\n[Planning step] Before answering, write brief private working notes: what exactly is being asked, the key facts and steps, likely pitfalls, and which tools (if any) you will use. Do NOT write the final answer yet.' }], onText: t => { plan += t; send({ type: 'thinking', t }); } });
        trace.push({ type: 'thinking', text: plan.slice(0, 8000) });
        work = [...work.slice(0, -1), { ...last, content: last.content + `\n\n[Your private analysis]\n${plan.slice(0, 8000)}\n\n[Now write the final answer for the user. Do not repeat the analysis.]` }];
      }
      // 2) answer loop: the model may call tools (up to tools.max_steps rounds); text before a call is kept, the call itself is hidden
      const toolsOn = Tools.enabled(S).length > 0, maxSteps = Math.max(1, S.get('tools.max_steps')), TAG = '```tool:';
      for (let stepNo = 1; ; stepNo++) {
        const allow = stepNo < maxSteps; let step = '', sent = 0;
        const forward = upto => { if (upto > sent) { const t = step.slice(sent, upto); out += t; send({ type: 'delta', t }); sent = upto; } };
        await P.streamChat(p, key, { ...base, system, msgs: work, onText: t => {
          step += t; if (!toolsOn) return forward(step.length);
          const i = step.indexOf(TAG); if (i >= 0) return forward(i);
          let safe = step.length; for (let k = Math.min(TAG.length - 1, step.length); k > 0; k--) if (TAG.startsWith(step.slice(-k))) { safe = step.length - k; break; } forward(safe); } });
        const call = toolsOn ? Tools.parseCall(step) : null;
        if (!call) { forward(step.length); break; }
        forward(call.start);
        if (!allow) break; // out of steps: a further tool call is dropped, never shown
        const shown = {}; for (const [k, v] of Object.entries(call.args)) if (!k.startsWith('_')) shown[k] = String(v).slice(0, 160);
        send({ type: 'tool', name: call.name, args: shown }); const r = await Tools.run(call.name, call.args, { app, db, S, user });
        trace.push({ type: 'tool', name: call.name, args: shown, ok: r.ok, result: r.text.slice(0, 700) }); send({ type: 'tool_result', name: call.name, ok: r.ok, result: r.text.slice(0, 700) });
        work = [...work, { role: 'assistant', content: step.slice(0, call.end) }, { role: 'user', content: `TOOL RESULT (${call.name}${r.ok ? '' : ' - failed'}):\n${r.text}\n\n` + (stepNo + 1 >= maxSteps ? 'Answer the user now using what you have; no more tools.' : 'Continue: call another tool if you still need one, otherwise answer the user.') }];
        if (out && !out.endsWith('\n\n')) { const gap = out.endsWith('\n') ? '\n' : '\n\n'; out += gap; send({ type: 'delta', t: gap }); }
      }
      if (toolsOn && !out.trim() && trace.some(x => x.type === 'tool')) throw new Error('the AI used tools but gave no answer (step limit reached); try again or rephrase');
    } catch (e) { if (ac.signal.aborted) stopped = true; else err = String(e.message || e).slice(0, 500); }
    finished = true; const ms = Date.now() - t0;
    db.prepare('UPDATE messages SET content=?,err=?,trace=? WHERE id=?').run(out, err || null, trace.length ? JSON.stringify(trace) : null, mid); touch(cid);
    try { // prompt log: metadata always, content only while ai.keep_logs is on
      const keep = S.get('ai.keep_logs'), last = msgs.at(-1), atts = keep && S.get('ai.keep_files') && target.attachments ? keepCopies(JSON.parse(target.attachments)) : null;
      db.prepare('INSERT INTO ai_log(id,user_id,user_name,ip,provider,model,ok,ms,chars,err,system,prompt,reply,attachments) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(crypto.randomBytes(8).toString('hex'), user.id, user.name, S.get('security.log_ip') ? c.ip : null, p ? p.id : 'none', model, err ? 0 : 1, ms, out.length, err || (stopped ? 'stopped by user' : null), keep ? system || null : null, keep ? String(last ? last.content : target.content).slice(0, 30000) : null, keep ? out.slice(0, 30000) : null, atts && atts.length ? JSON.stringify(atts) : null);
    } catch (e) { console.error('ai_log:', e.message); }
    const qi = app.quotaInfo(user);
    // short AI-written title for a brand-new chat (runs after the answer was delivered; never blocks or fails the chat)
    const titleTask = async () => {
      if (err || stopped || !out || !p || !S.get('ai.ai_titles')) return;
      const firstTitle = String(target.content || '').replace(/\s+/g, ' ').slice(0, 60), cv = db.prepare('SELECT title FROM conversations WHERE id=?').get(cid);
      if (!cv || cv.title !== firstTitle || db.prepare("SELECT COUNT(*) n FROM messages WHERE conversation_id=? AND role='assistant' AND content<>''").get(cid).n !== 1) return;
      let t = ''; await P.streamChat(p, prov.key(p), { model, msgs: [{ role: 'user', content: `Write a short title (at most 6 words, no quotes, no trailing punctuation) for this conversation, in the same language as the user.\n\nUser: ${String(target.content || '').slice(0, 500)}\nAssistant: ${out.slice(0, 500)}` }], system: '', temperature: -1, maxTokens: 32, idleMs: 12000, fetch: app.fetchImpl, onText: x => { t += x; } });
      t = t.split('\n')[0].replace(/^[#*"'`\s]+|["'`*.\s]+$/g, '').slice(0, 60); if (t.length < 2) return;
      db.prepare('UPDATE conversations SET title=? WHERE id=? AND title=?').run(t, cid, firstTitle);
    };
    if (wantStream) { send(err ? { type: 'error', message: err } : { type: 'done', ms, chars: out.length, stopped, used: qi.used, limit: qi.limit }); c.res.end(); titleTask().catch(() => {}); return; }
    c.send(200, { conversation_id: cid, message_id: mid, group: grp, reply: out || (err ? '⚠ ' + err : ''), ...(err ? { error: err } : {}), ms, used: qi.used, limit: qi.limit }); titleTask().catch(() => {});
  });

  // ---- my custom instructions (added to every chat's system prompt) ----
  route('GET', '/api/me/instructions', { auth: 'user' }, async c => c.send(200, { instructions: (db.prepare('SELECT instructions FROM users WHERE id=?').get(c.user.id) || {}).instructions || '', max: S.get('ai.custom_instructions_max'), enabled: !!S.get('ai.custom_instructions_enabled') }));
  route('PUT', '/api/me/instructions', { auth: 'user', rate: 'admin_per_min' }, async c => {
    if (!S.get('ai.custom_instructions_enabled')) return c.fail(403, 'disabled'); const b = await c.json(), v = String(b.instructions ?? '').trim();
    if (v.length > S.get('ai.custom_instructions_max')) return c.fail(400, `max ${S.get('ai.custom_instructions_max')} characters`); db.prepare('UPDATE users SET instructions=? WHERE id=?').run(v, c.user.id); c.send(200, { ok: true });
  });

  // ---- long-term memory: facts the AI saved (remember tool) or the user typed; the user can see and delete every one ----
  route('GET', '/api/me/memory', { auth: 'user' }, async c => c.send(200, { enabled: !!S.get('ai.memory_enabled'), max: S.get('ai.memory_max'), items: db.prepare('SELECT id,fact,created_at FROM user_memory WHERE user_id=? ORDER BY id DESC').all(c.user.id) }));
  route('POST', '/api/me/memory', { auth: 'user', rate: 'admin_per_min' }, async c => {
    if (!S.get('ai.memory_enabled')) return c.fail(403, 'disabled'); const f = String((await c.json()).fact || '').trim().slice(0, 300); if (f.length < 3) return c.fail(400, 'fact too short');
    if (db.prepare('SELECT COUNT(*) n FROM user_memory WHERE user_id=?').get(c.user.id).n >= S.get('ai.memory_max')) return c.fail(409, 'memory is full'); const r = db.prepare('INSERT INTO user_memory(user_id,fact) VALUES(?,?)').run(c.user.id, f); c.send(201, { id: Number(r.lastInsertRowid) });
  });
  route('DELETE', '/api/me/memory/:id', { auth: 'user' }, async c => { db.prepare('DELETE FROM user_memory WHERE id=? AND user_id=?').run(+c.params.id || 0, c.user.id); c.send(200, { ok: true }); });
  route('DELETE', '/api/me/memory', { auth: 'user' }, async c => { db.prepare('DELETE FROM user_memory WHERE user_id=?').run(c.user.id); c.send(200, { ok: true }); });

  // ---- thumbs up / down on an AI answer ----
  const ownAnswer = (c, id) => db.prepare("SELECT m.id,m.provider,m.model FROM messages m JOIN conversations v ON v.id=m.conversation_id WHERE m.id=? AND m.role='assistant' AND v.user_id=?").get(id, c.user.id);
  route('POST', '/api/messages/:id/rating', { auth: 'user', rate: 'vote_per_min' }, async c => {
    if (!S.get('ai.answer_rating')) return c.fail(403, 'disabled'); const m = ownAnswer(c, +c.params.id); if (!m) return c.fail(404, 'message not found'); const b = await c.json(), r = +b.rating;
    if (r !== 1 && r !== -1) return c.fail(400, 'rating must be 1 or -1');
    db.prepare('INSERT INTO message_feedback(message_id,user_id,rating,comment,provider,model) VALUES(?,?,?,?,?,?) ON CONFLICT(message_id,user_id) DO UPDATE SET rating=excluded.rating,comment=excluded.comment,created_at=unixepoch()').run(m.id, c.user.id, r, String(b.comment || '').trim().slice(0, 500), m.provider, m.model); c.send(200, { ok: true, rating: r });
  });
  route('DELETE', '/api/messages/:id/rating', { auth: 'user' }, async c => { const m = ownAnswer(c, +c.params.id); if (!m) return c.fail(404, 'message not found'); db.prepare('DELETE FROM message_feedback WHERE message_id=? AND user_id=?').run(m.id, c.user.id); c.send(200, { ok: true }); });

  // ---- password change (old AI Hub: POST /api/pw) ----
  route('POST', '/api/auth/password', { auth: 'user', rate: 'login_per_min' }, async c => {
    const b = await c.json(), u = db.prepare('SELECT * FROM users WHERE id=?').get(c.user.id);
    if (!A.verifyPassword(String(b.old || ''), u.pass_hash)) return c.fail(403, 'current password is wrong');
    const pe = A.passwordProblem(b.password, S); if (pe) return c.fail(400, pe);
    db.prepare('UPDATE users SET pass_hash=? WHERE id=?').run(A.hashPassword(b.password, S.get('security.scrypt_cost_log2')), u.id);
    db.prepare('DELETE FROM sessions WHERE user_id=? AND id!=?').run(u.id, c.session ? c.session.sid_hash : ''); log(c.user, 'password_change', null, c.ip); c.send(200, { ok: true });
  });

  // ---- export / import ----
  route('GET', '/api/export/chats', { auth: 'user', rate: 'models_per_min' }, async c => {
    if (!S.get('flag.export_chat')) return c.fail(403, 'disabled');
    const chats = db.prepare('SELECT id,title,pinned,created_at FROM conversations WHERE user_id=? ORDER BY id').all(c.user.id).map(cv => ({ ...cv, pinned: !!cv.pinned, msgs: db.prepare('SELECT role,content,provider,model,grp,err,attachments,docs,ts FROM messages WHERE conversation_id=? ORDER BY id').all(cv.id).map(m => ({ role: m.role, content: m.content, provider: m.provider, model: m.model, grp: m.grp, err: m.err, ts: m.ts, files: m.attachments ? JSON.parse(m.attachments).map(a => a.name) : [], docs: m.docs ? JSON.parse(m.docs) : [] })) }));
    c.res.setHeader('Content-Disposition', 'attachment; filename="chats.json"'); c.send(200, { version: 1, exported_at: Math.floor(Date.now() / 1000), chats });
  });
  route('POST', '/api/import/chats', { auth: 'user', rate: 'share_per_hour' }, async c => {
    if (!S.get('flag.import_chat')) return c.fail(403, 'disabled');
    const b = await body(c, 40e6), list = Array.isArray(b.chats) ? b.chats : Array.isArray(b) ? b : null; if (!list) return c.fail(400, 'expected {chats:[...]}');
    const room = S.get('ai.max_chats_per_user') - db.prepare('SELECT COUNT(*) n FROM conversations WHERE user_id=?').get(c.user.id).n, cap = S.get('ai.max_message_chars'); let n = 0, m = 0;
    tx(() => { for (const ch of list.slice(0, Math.max(0, Math.min(200, room)))) {
      const msgs = (Array.isArray(ch.msgs) ? ch.msgs : Array.isArray(ch.messages) ? ch.messages : []).slice(0, 2000).filter(x => x && (x.role === 'user' || x.role === 'assistant')); if (!ch || !msgs.length) continue;
      const cid = Number(db.prepare('INSERT INTO conversations(user_id,title,pinned,updated_at) VALUES(?,?,?,unixepoch())').run(c.user.id, String(ch.title || 'Imported').slice(0, 80), ch.pinned || ch.pin ? 1 : 0).lastInsertRowid); n++;
      for (const x of msgs) { const r = db.prepare('INSERT INTO messages(conversation_id,role,content,provider,model,grp,err) VALUES(?,?,?,?,?,?,?)').run(cid, x.role, String(x.content ?? '').slice(0, cap), x.provider || x.pid ? String(x.provider || x.pid).slice(0, 40) : null, x.model ? String(x.model).slice(0, 120) : null, (x.grp ?? x.g) != null ? String(x.grp ?? x.g).slice(0, 40) : null, x.err ? String(x.err).slice(0, 500) : null); m++; if (x.role === 'user' && (x.grp ?? x.g) == null) db.prepare('UPDATE messages SET grp=? WHERE id=?').run(String(r.lastInsertRowid), Number(r.lastInsertRowid)); }
    } });
    log(c.user, 'chat_import', `${n} chats ${m} messages`, c.ip); c.send(200, { chats: n, messages: m });
  });

  // ---- shared (read-only) chats ----
  route('POST', '/api/shares', { auth: 'user', rate: 'share_per_hour' }, async c => {
    if (!S.get('flag.share_chat')) return c.fail(403, 'disabled'); const b = await c.json(), cv = ownConv(c, b.conversation_id), cap = S.get('share.max_chars');
    const names = new Map(), nm = id => { if (!names.has(id)) names.set(id, (id && prov.row(id)?.name) || id || 'AI'); return names.get(id); };
    const m = db.prepare("SELECT role,content,provider FROM messages WHERE conversation_id=? AND content!='' AND err IS NULL ORDER BY id LIMIT ?").all(cv.id, S.get('share.max_messages')).map(x => ({ r: x.role === 'user' ? 'u' : 'a', c: x.content.slice(0, cap), p: x.role === 'user' ? '' : nm(x.provider) }));
    if (!m.length) return c.fail(400, 'chat is empty'); const id = crypto.randomBytes(6).toString('hex');
    db.prepare('INSERT INTO shares(id,user_id,title,body) VALUES(?,?,?,?)').run(id, c.user.id, cv.title.slice(0, 80), JSON.stringify(m)); log(c.user, 'share_create', id, c.ip); c.send(201, { id, url: '/s/' + id });
  });
  route('GET', '/api/shares', { auth: 'user' }, async c => c.send(200, db.prepare('SELECT id,title,created_at FROM shares WHERE user_id=? ORDER BY created_at DESC LIMIT 200').all(c.user.id)));
  route('DELETE', '/api/shares/:id', { auth: 'user' }, async c => { const r = db.prepare('DELETE FROM shares WHERE id=? AND (user_id=? OR ?)').run(c.params.id, c.user.id, A.can(c.user.role, 'admin') ? 1 : 0); r.changes ? c.send(200, { ok: true }) : c.fail(404, 'not found'); });
  const th = () => S.get('app.default_lang') === 'th', T = k => ({ by: th() ? 'แชร์โดย' : 'Shared by', u: th() ? 'ผู้ใช้' : 'User', nf: th() ? 'ไม่พบลิงก์นี้ หรือถูกลบแล้ว' : 'This link was not found or has been removed.' }[k]);
  app.web('/s/', async c => {
    const r = /^\/s\/([a-f0-9]{12})$/.exec(c.url.pathname), row = r && db.prepare('SELECT s.*,u.name uname FROM shares s JOIN users u ON u.id=s.user_id WHERE s.id=?').get(r[1]), ttl = S.get('share.ttl_days'), dead = row && ttl > 0 && row.created_at + ttl * 86400 < Date.now() / 1000;
    c.res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    if (!row || dead) return c.send(404, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:system-ui,sans-serif;padding:40px">${esc(T('nf'))}</body>`, 'text/html');
    const site = th() ? S.get('app.name_th') : S.get('app.name'), who = S.get('share.show_author') ? `${esc(T('by'))} ${esc(row.uname)} · ` : '', date = new Date(row.created_at * 1000).toLocaleString(S.get('i18n.date_locale'));
    c.send(200, `<!doctype html><html lang="${th() ? 'th' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>${esc(row.title)}</title><style>:root{color-scheme:light dark}body{font:15px/1.7 system-ui,'Noto Sans Thai',sans-serif;max-width:820px;margin:0 auto;padding:24px;background:Canvas;color:CanvasText}.m{white-space:pre-wrap;border:1px solid #8886;border-radius:14px;padding:12px 16px;margin:12px 0;word-break:break-word}.u{margin-left:14%;background:#8881}small{opacity:.7}</style></head><body><h2>${esc(row.title)}</h2><small>${who}${esc(date)} · ${esc(site)}</small>${JSON.parse(row.body).map(m => `<div class="m ${m.r === 'u' ? 'u' : ''}"><small>${m.r === 'u' ? esc(T('u')) : esc(m.p || 'AI')}</small>\n${esc(m.c)}</div>`).join('')}</body></html>`, 'text/html');
  });
  app.purgeShares = () => { const ttl = S.get('share.ttl_days'); return ttl > 0 ? Number(db.prepare('DELETE FROM shares WHERE created_at<?').run(Math.floor(Date.now() / 1000) - ttl * 86400).changes) : 0; };
};
