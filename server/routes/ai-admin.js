// Admin side of the AI gateway: providers (+setup guide, test; status & model rules live in routes/status.js), prompt log (search/export/purge), invites, shares, usage stats, system info, backups.
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const P = require('../lib/providers'), A = require('../lib/auth');

const E = (status, message) => Object.assign(new Error(message), { status });
const like = s => '%' + String(s).replace(/[\\%_]/g, m => '\\' + m) + '%';
const ATT_REF = /^[a-f0-9]{64}\.[a-z0-9]{1,5}$/;

module.exports = app => {
  const { db, S, route, log } = app, prov = app.providers;
  const guard = fn => async c => { try { return await fn(c); } catch (e) { if (e.status) return c.fail(e.status, e.message); throw e; } };

  // ---- providers ----
  route('GET', '/api/admin/providers', { auth: 'viewer' }, async c => c.send(200, prov.all().map(p => prov.forAdmin(p))));
  route('POST', '/api/admin/providers', { auth: 'admin', rate: 'admin_per_min' }, guard(async c => { const p = prov.save(await c.json(), { create: true }); log(c.user, 'provider_create', p.id, c.ip); c.send(201, prov.forAdmin(p)); }));
  route('PATCH', '/api/admin/providers/:id', { auth: 'admin', rate: 'admin_per_min' }, guard(async c => {
    if (c.params.id === 'default') return c.fail(400, 'the legacy default provider is configured through ai.provider_url / ai.api_key');
    const b = await c.json(), p = prov.save({ ...b, id: c.params.id }); log(c.user, 'provider_update', `${p.id} ${Object.keys(b).filter(k => k !== 'api_key').join(',')}${b.api_key ? ' key' : ''}`, c.ip); c.send(200, prov.forAdmin(p));
  }));
  route('DELETE', '/api/admin/providers/:id', { auth: 'admin', rate: 'admin_per_min' }, async c => { if (!prov.remove(c.params.id)) return c.fail(404, 'no such provider'); log(c.user, 'provider_delete', c.params.id, c.ip); c.send(200, { ok: true }); });
  async function test(p) {
    const t0 = Date.now(); let text = '';
    try { await P.streamChat(p, prov.key(p), { model: p.model, msgs: [{ role: 'user', content: 'Reply with the single word OK.' }], system: '', temperature: -1, maxTokens: 32, idleMs: 30000, fetch: app.fetchImpl, onText: t => { text += t; } }); return { ok: true, text: text.slice(0, 80), ms: Date.now() - t0 }; }
    catch (e) { return { ok: false, error: String(e.message || e).slice(0, 300), ms: Date.now() - t0 }; }
  }
  route('POST', '/api/admin/providers/:id/test', { auth: 'admin', rate: 'admin_per_min' }, async c => { const p = prov.row(c.params.id); if (!p) return c.fail(404, 'no such provider'); c.send(200, await test(p)); });
  // One-step setup used by the guide: apply the preset defaults, store the key, enable, test.
  route('POST', '/api/admin/providers/:id/quick', { auth: 'admin', rate: 'admin_per_min' }, guard(async c => {
    const b = await c.json(), sd = P.SEED.find(s => s[0] === c.params.id), cur = prov.row(c.params.id); if (!sd || !cur) throw E(404, 'unknown preset');
    if (sd[5]?.needs_key !== 0 && !String(b.api_key || '').trim()) throw E(400, 'api_key required');
    const p = prov.save({ id: sd[0], type: sd[2], url: sd[3], model: sd[4], api_key: b.api_key, enabled: true }); log(c.user, 'provider_quick_setup', p.id, c.ip); const tr = await test(p); await require('../lib/status').checkOne(app, p.id).catch(() => {}); c.send(200, { provider: prov.forAdmin(prov.row(p.id)), test: tr });
  }));

  // ---- prompt log ----
  function where(q) {
    const cond = ['1=1'], args = [];
    if (q.q) { cond.push("(prompt LIKE ? ESCAPE '\\' OR reply LIKE ? ESCAPE '\\' OR user_name LIKE ? ESCAPE '\\' OR attachments LIKE ? ESCAPE '\\')"); args.push(like(q.q), like(q.q), like(q.q), like(q.q)); }
    if (q.user_id) { cond.push('user_id=?'); args.push(+q.user_id); } if (q.provider) { cond.push('provider=?'); args.push(String(q.provider)); }
    if (q.ok === '1' || q.ok === '0') { cond.push('ok=?'); args.push(+q.ok); } if (q.att === '1') cond.push('attachments IS NOT NULL');
    const d = v => { const t = Date.parse(v); return Number.isFinite(t) ? Math.floor(t / 1000) : null; }, f = q.from && d(q.from), t = q.to && d(q.to);
    if (f) { cond.push('ts>=?'); args.push(f); } if (t) { cond.push('ts<?'); args.push(t + 86400); }
    return { sql: cond.join(' AND '), args };
  }
  const brief = 'id,ts,user_id,user_name,provider,model,ok,ms,chars,err,substr(prompt,1,160) p,substr(reply,1,100) r,attachments IS NOT NULL att';
  route('GET', '/api/admin/ai-log', { auth: 'admin' }, async c => {
    const w = where(c.query), lim = Math.min(+c.query.limit || S.get('admin.log_page_size'), 200), off = Math.max(0, +c.query.offset || 0);
    c.send(200, { total: db.prepare(`SELECT COUNT(*) n FROM ai_log WHERE ${w.sql}`).get(...w.args).n, rows: db.prepare(`SELECT ${brief} FROM ai_log WHERE ${w.sql} ORDER BY ts DESC, rowid DESC LIMIT ? OFFSET ?`).all(...w.args, lim, off).map(r => ({ ...r, att: !!r.att })) });
  });
  route('GET', '/api/admin/ai-log/export', { auth: 'admin', rate: 'admin_per_min' }, async c => {
    const w = where(c.query), rows = db.prepare(`SELECT id,ts,user_name,ip,provider,model,ok,ms,chars,err,system,prompt,reply,attachments FROM ai_log WHERE ${w.sql} ORDER BY ts DESC LIMIT ?`).all(...w.args, S.get('admin.export_max_rows'));
    log(c.user, 'ailog_export', `${rows.length} rows`, c.ip);
    if (c.query.format === 'json') { c.res.setHeader('Content-Disposition', 'attachment; filename="ai-log.json"'); return c.send(200, rows.map(r => ({ ...r, attachments: r.attachments ? JSON.parse(r.attachments) : [] }))); }
    const q = v => '"' + String(v ?? '').replace(/"/g, '""').replace(/^([=+\-@])/, "'$1") + '"'; // quote + neutralise spreadsheet formulas
    c.res.setHeader('Content-Disposition', 'attachment; filename="ai-log.csv"');
    c.send(200, '\ufeff' + ['time,user,ip,provider,model,ok,ms,chars,error,attachments,prompt,reply', ...rows.map(r => [new Date(r.ts * 1000).toISOString(), r.user_name, r.ip, r.provider, r.model, r.ok ? 'ok' : 'fail', r.ms, r.chars, r.err, (r.attachments ? JSON.parse(r.attachments).map(a => a.name).join(' | ') : ''), r.prompt, r.reply].map(q).join(','))].join('\r\n'), 'text/csv');
  });
  route('GET', '/api/admin/ai-log/:id', { auth: 'admin' }, async c => { const r = db.prepare('SELECT * FROM ai_log WHERE id=?').get(c.params.id); if (!r) return c.fail(404, 'not found'); log(c.user, 'ailog_view', r.id, c.ip); c.send(200, { ...r, attachments: r.attachments ? JSON.parse(r.attachments) : [] }); });
  route('GET', '/api/admin/ai-log/:id/file/:i', { auth: 'admin' }, async c => {
    const r = db.prepare('SELECT attachments FROM ai_log WHERE id=?').get(c.params.id), a = r && r.attachments ? JSON.parse(r.attachments)[+c.params.i] : null;
    if (!a || !a.ref || !ATT_REF.test(a.ref)) return c.fail(404, 'file not kept (it may have been purged by the retention policy)');
    const f = path.join(app.dataDir, 'ai-attachments', a.ref); if (!fs.existsSync(f)) return c.fail(404, 'file not kept (it may have been purged by the retention policy)');
    const ext = a.ref.split('.').pop(), mt = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf' }[ext];
    log(c.user, 'ailog_file', `${c.params.id}#${c.params.i}`, c.ip);
    c.res.writeHead(200, { 'Content-Type': mt || 'application/octet-stream', 'Content-Disposition': `${mt && c.query.inline === '1' ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(a.name)}`, 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, no-store' }); fs.createReadStream(f).pipe(c.res);
  });
  route('POST', '/api/admin/ai-log/purge', { auth: 'admin', rate: 'admin_per_min' }, async c => {
    const b = await c.json(), what = ['logs', 'files', 'all'].includes(b.what) ? b.what : 'all', days = Math.max(0, +b.days || S.get('ai.retention_days') || 30), r = app.purgeAiLog({ days, all: !!b.all, what });
    log(c.user, 'ailog_purge', `${what} ${b.all ? 'ALL' : days + 'd'} -> ${r.logs} logs, ${r.files} files`, c.ip); c.send(200, r);
  });
  route('GET', '/api/admin/users/:id/conversations', { auth: 'admin' }, async c => { log(c.user, 'chats_view', c.params.id, c.ip); c.send(200, db.prepare('SELECT id,title,created_at,COALESCE(updated_at,created_at) updated_at,(SELECT COUNT(*) FROM messages m WHERE m.conversation_id=conversations.id) n FROM conversations WHERE user_id=? ORDER BY updated_at DESC LIMIT 300').all(+c.params.id || 0)); });
  route('GET', '/api/admin/users/:id/conversations/:cid', { auth: 'admin' }, async c => {
    const cv = db.prepare('SELECT id,title FROM conversations WHERE id=? AND user_id=?').get(+c.params.cid || 0, +c.params.id || 0); if (!cv) return c.fail(404, 'not found');
    c.send(200, { ...cv, messages: db.prepare('SELECT role,substr(content,1,20000) content,provider,model,err,attachments,ts FROM messages WHERE conversation_id=? ORDER BY id').all(cv.id).map(m => ({ ...m, attachments: m.attachments ? JSON.parse(m.attachments).map(a => a.name) : [] })) });
  });

  // ---- invites ----
  route('GET', '/api/admin/invites', { auth: 'admin' }, async c => c.send(200, db.prepare('SELECT i.*,u.name created_by_name FROM invites i LEFT JOIN users u ON u.id=i.created_by ORDER BY i.created_at DESC LIMIT 500').all()));
  route('POST', '/api/admin/invites', { auth: 'admin', rate: 'admin_per_min' }, async c => {
    const b = await c.json(), code = crypto.randomBytes(4).toString('hex'), days = Math.max(0, +b.days || 0), max = Math.max(0, Math.trunc(+b.max_uses || 0));
    db.prepare('INSERT INTO invites(code,note,max_uses,expires_at,created_by) VALUES(?,?,?,?,?)').run(code, String(b.note || '').slice(0, 60), max, days ? Math.floor(Date.now() / 1000) + days * 86400 : null, c.user.id); log(c.user, 'invite_create', code, c.ip); c.send(201, { code });
  });
  route('DELETE', '/api/admin/invites/:code', { auth: 'admin', rate: 'admin_per_min' }, async c => { db.prepare('DELETE FROM invites WHERE code=?').run(c.params.code); log(c.user, 'invite_delete', c.params.code, c.ip); c.send(200, { ok: true }); });

  // ---- shared chats ----
  route('GET', '/api/admin/shares', { auth: 'admin' }, async c => c.send(200, db.prepare('SELECT s.id,s.title,s.created_at,u.name user_name,json_array_length(s.body) n FROM shares s JOIN users u ON u.id=s.user_id ORDER BY s.created_at DESC LIMIT 500').all()));

  // ---- usage stats / system / backup ----
  route('GET', '/api/admin/ai-stats', { auth: 'viewer' }, async c => {
    const day = 86400, now = Math.floor(Date.now() / 1000), t0 = now - (now % day), days = {}; for (let i = 6; i >= 0; i--) days[new Date((t0 - i * day) * 1000).toISOString().slice(0, 10)] = 0;
    for (const r of db.prepare("SELECT date(ts,'unixepoch') d,COUNT(*) n FROM ai_log WHERE ts>=? GROUP BY d").all(t0 - 6 * day)) if (r.d in days) days[r.d] = r.n;
    const by = {}, avg = {}; for (const r of db.prepare('SELECT provider,COUNT(*) n,CAST(AVG(ms) AS INTEGER) a FROM ai_log GROUP BY provider').all()) { by[r.provider] = r.n; avg[r.provider] = r.a; }
    const tot = db.prepare('SELECT COUNT(*) n,SUM(ok=0) f FROM ai_log').get();
    c.send(200, { total: tot.n, fail: tot.f || 0, today: days[new Date(t0 * 1000).toISOString().slice(0, 10)], days, by, avg, top: db.prepare('SELECT user_name n,COUNT(*) v FROM ai_log GROUP BY user_id ORDER BY v DESC LIMIT 5').all(), users: db.prepare('SELECT COUNT(*) n FROM users').get().n, banned: db.prepare('SELECT COUNT(*) n FROM users WHERE banned=1').get().n });
  });
  route('GET', '/api/admin/system', { auth: 'viewer' }, async c => {
    const size = f => { try { return fs.statSync(f).size; } catch { return 0; } }, dbf = path.join(app.dataDir, 'app.db'), port = c.req.socket.localPort;
    const urls = Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => `http://${i.address}:${port}`);
    const att = path.join(app.dataDir, 'ai-attachments'), files = fs.existsSync(att) ? fs.readdirSync(att) : [], bdir = path.resolve(app.dataDir, S.get('backup.dir')), backups = fs.existsSync(bdir) ? fs.readdirSync(bdir).filter(f => /^app-.*\.db$/.test(f)).sort() : [];
    c.send(200, { uptime: Math.round(process.uptime()), node: process.version, mem_mb: Math.round(process.memoryUsage().rss / 1048576), db_bytes: size(dbf) + size(dbf + '-wal'), ai_log_rows: db.prepare('SELECT COUNT(*) n FROM ai_log').get().n, sessions: db.prepare('SELECT COUNT(*) n FROM sessions WHERE expires_at>unixepoch()').get().n, kept_files: files.length, kept_bytes: files.reduce((a, f) => a + size(path.join(att, f)), 0), urls, port, backups: backups.slice(-10).reverse(), maintenance: S.get('app.maintenance_mode') });
  });
  route('POST', '/api/admin/backup', { auth: 'super_admin', rate: 'admin_per_min' }, async c => { const f = app.backupNow(); log(c.user, 'backup', path.basename(f), c.ip); c.send(200, { file: path.basename(f) }); });
  route('GET', '/api/admin/backup/:name', { auth: 'super_admin' }, async c => {
    if (!/^app-[\w.-]+\.db$/.test(c.params.name)) return c.fail(400, 'bad name'); const f = path.join(path.resolve(app.dataDir, S.get('backup.dir')), c.params.name); if (!fs.existsSync(f)) return c.fail(404, 'not found');
    log(c.user, 'backup_download', c.params.name, c.ip); c.res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(f).size, 'Content-Disposition': `attachment; filename="${c.params.name}"`, 'Cache-Control': 'no-store' }); fs.createReadStream(f).pipe(c.res);
  });
};
