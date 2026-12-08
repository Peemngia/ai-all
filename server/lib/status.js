// Live availability of every AI provider: periodic probe + what real chats experienced + admin override.
//   probe 'models' = GET the provider's model list (free, no tokens)         <- default
//   probe 'chat'   = send a 1-word prompt (costs a few tokens, proves chat really works)
// A failed model-list call falls back to the tiny chat probe when status.chat_fallback is on (some providers have no /models).
const P = require('./providers');

// Coarse reason shown to ordinary users (never the raw upstream message, which may mention keys or accounts).
function classify(msg) {
  const m = String(msg || '');
  if (!m) return '';
  if (/\b(401|403)\b|unauthor|forbidden|invalid.*(key|token)|api key|permission/i.test(m)) return 'auth';
  if (/\b402\b|credit|quota|billing|insufficient|balance|exceeded your/i.test(m)) return 'quota';
  if (/\b429\b|rate.?limit|too many/i.test(m)) return 'rate';
  if (/timed out|timeout|aborted/i.test(m)) return 'timeout';
  if (/\b5\d\d\b|overload|unavailable|bad gateway/i.test(m)) return 'server';
  if (/ECONN|ENOTFOUND|fetch failed|network|EAI_AGAIN|socket/i.test(m)) return 'network';
  return 'error';
}

async function probe(prov, p, { fetchImpl, S }) {
  const key = prov.key(p), t0 = Date.now(), mode = S.get('status.probe_mode'), timeout = S.get('status.timeout_ms');
  const chat = async () => { let text = ''; await P.streamChat(p, key, { model: p.model, msgs: [{ role: 'user', content: 'Reply with the single word OK.' }], system: '', temperature: -1, maxTokens: 16, idleMs: timeout, fetch: fetchImpl, onText: x => { text += x; } }); return text; };
  let models = null, err = '';
  if (mode !== 'chat') {
    const r = await P.listModels(p, key, { fetch: fetchImpl, timeoutMs: timeout });
    if (r.live) return { ok: true, ms: Date.now() - t0, models: r.list.length, err: '' };
    err = r.note || 'model list unavailable'; models = null;
    if (!S.get('status.chat_fallback')) return { ok: false, ms: Date.now() - t0, models, err };
  }
  try { const t1 = Date.now(); await chat(); return { ok: true, ms: Date.now() - t1, models, err: '' }; }
  catch (e) { return { ok: false, ms: Date.now() - t0, models, err: String(e.message || e).slice(0, 300) }; }
}

// Real chats are the best evidence: several failures in a row in the last half hour mean "degraded" even if the probe passes
// (typical when the model list works but the credit is used up).
function recentChats(db, id) {
  const rows = db.prepare('SELECT ok,err FROM ai_log WHERE provider=? AND ts>=unixepoch()-1800 ORDER BY ts DESC, rowid DESC LIMIT 5').all(id);
  return { n: rows.length, failing: rows.length >= 3 && rows.every(r => !r.ok), err: (rows.find(r => !r.ok) || {}).err || '' };
}

async function checkOne(app, id) {
  const { db, S, providers: prov } = app, p = prov.row(id); if (!p || p.id === 'default' && !p.url) return null;
  if (!p.enabled || !prov.usable(p)) { db.prepare('UPDATE ai_providers SET status=?,last_checked=unixepoch(),last_error=NULL WHERE id=?').run('unknown', id); return { id, skipped: prov.state(p) }; }
  const r = await probe(prov, p, { fetchImpl: app.fetchImpl, S });
  if (p.id !== 'default') {
    db.prepare('INSERT INTO provider_health(provider_id,ok,ms,models,err) VALUES(?,?,?,?,?)').run(id, r.ok ? 1 : 0, r.ms, r.models, r.err || null);
    db.prepare('DELETE FROM provider_health WHERE provider_id=? AND id NOT IN (SELECT id FROM provider_health WHERE provider_id=? ORDER BY id DESC LIMIT ?)').run(id, id, S.get('status.history_keep'));
    const need = S.get('status.down_after_failures'), last = db.prepare('SELECT ok FROM provider_health WHERE provider_id=? ORDER BY id DESC LIMIT ?').all(id, need);
    const chats = recentChats(db, id); let st = 'up';
    if (!r.ok) st = last.length >= need && last.every(x => !x.ok) ? 'down' : 'degraded';
    else if (r.ms > S.get('status.slow_ms') || chats.failing) st = 'degraded';
    db.prepare('UPDATE ai_providers SET status=?,last_checked=unixepoch(),last_ms=?,last_error=?,last_models=COALESCE(?,last_models) WHERE id=?').run(st, r.ms, r.ok ? (chats.failing ? 'recent chats failed: ' + chats.err : null) : r.err, r.models, id);
    return { id, ok: r.ok, ms: r.ms, status: st, error: r.err || null };
  }
  return { id, ok: r.ok, ms: r.ms };
}

async function checkAll(app) {
  const ids = app.db.prepare('SELECT id FROM ai_providers WHERE enabled=1').all().map(r => r.id), out = [];
  for (let i = 0; i < ids.length; i += 4) out.push(...await Promise.all(ids.slice(i, i + 4).map(id => checkOne(app, id).catch(e => ({ id, error: e.message })))));
  app.status.lastRun = Date.now(); return out.filter(Boolean);
}

// Everything the status page / picker needs. `admin` additionally receives raw error text.
function snapshot(app, role) {
  const { db, S, providers: prov } = app, admin = ['admin', 'super_admin'].includes(role), win = S.get('status.window_checks'), day = Math.floor(Date.now() / 1000) - 86400, out = [];
  const stats = Object.fromEntries(db.prepare('SELECT provider,COUNT(*) n,SUM(ok) ok FROM ai_log WHERE ts>=? GROUP BY provider').all(day).map(r => [r.provider, r]));
  for (const p of prov.all()) {
    if (p.admin_only && !admin) continue;
    const state = prov.state(p); if (!admin && !S.get('status.show_unavailable') && !prov.usable(p)) continue;
    const hist = p.id === 'default' ? [] : db.prepare('SELECT ts,ok,ms FROM provider_health WHERE provider_id=? ORDER BY id DESC LIMIT ?').all(p.id, win).reverse();
    const okN = hist.filter(h => h.ok).length, u = stats[p.id], reason = classify(p.last_error);
    out.push({ id: p.id, name: p.name, type: p.type, model: p.model, pricing: p.pricing, free_note: p.free_note, site: p.site, state, available: prov.available(p), usable: prov.usable(p), ms: p.last_ms, checked: p.last_checked, models: p.last_models, note: p.status_note, reason: state === 'up' ? '' : reason,
      uptime: hist.length ? Math.round(okN / hist.length * 1000) / 10 : null, history: hist.map(h => ({ ok: !!h.ok, ms: h.ms })), calls24: u ? u.n : 0, success24: u && u.n ? Math.round(u.ok / u.n * 100) : null, ...(admin ? { error: p.last_error, manual_status: p.manual_status } : {}) });
  }
  const sum = { total: out.length, up: out.filter(x => x.state === 'up' || x.state === 'degraded').length, down: out.filter(x => x.state === 'down' || x.state === 'maintenance').length, unconfigured: out.filter(x => x.state === 'no_key' || x.state === 'disabled').length, free: out.filter(x => (x.state === 'up' || x.state === 'degraded') && x.pricing !== 'paid').length };
  return { providers: out, summary: sum, generated: Math.floor(Date.now() / 1000), interval_min: S.get('status.interval_min') };
}

module.exports = { classify, probe, checkOne, checkAll, snapshot, recentChats };
