// Auth, public config, users/tokens/sessions, settings, logs, stats, storage admin.
const A = require('../lib/auth'), St = require('../lib/storage'), path = require('path'), fs = require('fs'), crypto = require('crypto');
const pub = u => ({ id: u.id, email: u.email, name: u.name, role: u.role });
module.exports = app => {
  const { db, S, route, log } = app;
  route('GET', '/api/config', { auth: false }, async c => c.send(200, { settings: S.public(), version: require('../../package.json').version }));
  route('POST', '/api/auth/register', { auth: false, rate: 'register_per_hour', csrfExempt: true }, async c => {
    const mode = S.get('app.registration_open') ? S.get('app.registration_mode') : 'closed'; if (mode === 'closed') return c.fail(403, 'registration closed');
    const b = await c.json(), code = String(b.invite || '').trim(), now = Math.floor(Date.now() / 1000);
    const inv = mode === 'invite' ? db.prepare('SELECT * FROM invites WHERE code=?').get(code) : null;
    if (mode === 'invite' && !(inv && (!inv.max_uses || inv.uses < inv.max_uses) && (!inv.expires_at || inv.expires_at > now))) return c.fail(403, 'a valid invite code is required (it may have expired or been used up)');
    const email = String(b.email || '').trim().toLowerCase(), name = String(b.name || '').trim().slice(0, 80);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !name) return c.fail(400, 'valid email and name required');
    const pe = A.passwordProblem(b.password, S); if (pe) return c.fail(400, pe);
    if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) return c.fail(409, 'email already registered');
    const r = db.prepare('INSERT INTO users(email,name,pass_hash) VALUES(?,?,?)').run(email, name, A.hashPassword(b.password, S.get('security.scrypt_cost_log2')));
    if (inv) db.prepare('UPDATE invites SET uses=uses+1 WHERE code=?').run(code);
    log({ id: Number(r.lastInsertRowid) }, 'register', email, c.ip); c.send(201, { ok: true });
  });
  const fails = new Map();
  route('POST', '/api/auth/login', { auth: false, rate: 'login_per_min', csrfExempt: true }, async c => {
    const b = await c.json(), email = String(b.email || '').toLowerCase(), f = fails.get(email) || { n: 0, until: 0 };
    if (f.until > Date.now()) return c.fail(429, 'account temporarily locked');
    const u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
    const ok = u && !u.banned && A.verifyPassword(String(b.password || ''), u.pass_hash);
    if (!ok) { f.n++; if (f.n >= S.get('security.login_max_fail')) { f.until = Date.now() + S.get('security.login_lock_minutes') * 60000; f.n = 0; } fails.set(email, f); log(u, 'login_fail', email, c.ip); return c.fail(401, 'invalid credentials'); }
    fails.delete(email); if (A.needsRehash(u.pass_hash)) db.prepare('UPDATE users SET pass_hash=? WHERE id=?').run(A.hashPassword(String(b.password), S.get('security.scrypt_cost_log2')), u.id);
    const s = A.createSession(db, S, u.id, c.ip, c.req.headers['user-agent']);
    c.setCookie('sid', s.sid); c.setCookie('csrf', s.csrf, { httpOnly: false }); log(u, 'login', null, c.ip); c.send(200, { user: pub(u), csrf: s.csrf });
  });
  route('POST', '/api/auth/logout', { auth: 'user' }, async c => { db.prepare('DELETE FROM sessions WHERE id=?').run(c.session ? c.session.sid_hash : ''); c.setCookie('sid', '', { maxAge: 0 }); c.send(200, { ok: true }); });
  route('GET', '/api/auth/me', { auth: false }, async c => c.send(200, { user: c.user ? pub(c.user) : null, csrf: c.session ? c.session.csrf : null, quota: c.user ? app.quotaInfo(c.user) : null }));
  // API tokens (own)
  route('POST', '/api/tokens', { auth: 'user' }, async c => {
    const b = await c.json(); if (db.prepare('SELECT COUNT(*) n FROM api_tokens WHERE user_id=? AND revoked=0').get(c.user.id).n >= S.get('security.token_max_per_user')) return c.fail(400, 'token limit reached');
    const t = A.newApiToken(); db.prepare('INSERT INTO api_tokens(user_id,name,token_hash) VALUES(?,?,?)').run(c.user.id, String(b.name || 'token').slice(0, 60), A.sha(t)); log(c.user, 'token_create', b.name, c.ip); c.send(201, { token: t, note: 'shown once' });
  });
  route('GET', '/api/tokens', { auth: 'user' }, async c => c.send(200, db.prepare('SELECT id,name,last_used,revoked,created_at FROM api_tokens WHERE user_id=?').all(c.user.id)));
  route('DELETE', '/api/tokens/:id', { auth: 'user' }, async c => { db.prepare('UPDATE api_tokens SET revoked=1 WHERE id=? AND (user_id=? OR ?)').run(+c.params.id, c.user.id, A.can(c.user.role, 'admin') ? 1 : 0); c.send(200, { ok: true }); });
  // Admin: settings
  route('GET', '/api/admin/settings', { auth: 'viewer' }, async c => c.send(200, S.all()));
  route('PUT', '/api/admin/settings', { auth: 'admin', rate: 'admin_per_min' }, async c => {
    const b = await c.json(), changes = Array.isArray(b) ? b : [b], out = [];
    for (const { key, value } of changes) { try { if (value === '********') continue; S.set(key, value); out.push(key); } catch (e) { return c.fail(400, `${key}: ${e.message}`); } }
    log(c.user, 'settings_update', out.join(','), c.ip); c.send(200, { updated: out });
  });
  // Admin: users
  route('GET', '/api/admin/users', { auth: 'viewer' }, async c => {
    const day = new Date(); day.setUTCHours(0, 0, 0, 0);
    c.send(200, db.prepare('SELECT u.id,u.email,u.name,u.role,u.banned,u.created_at,u.daily_quota,u.last_seen,(SELECT COUNT(*) FROM conversations v WHERE v.user_id=u.id) chats,(SELECT COUNT(*) FROM ai_log l WHERE l.user_id=u.id AND l.ok=1 AND l.ts>=?) used_today FROM users u ORDER BY u.id LIMIT 1000').all(Math.floor(day / 1000)));
  });
  route('POST', '/api/admin/users', { auth: 'admin', rate: 'admin_per_min' }, async c => {
    const b = await c.json(), role = b.role || 'user'; if (!(role in A.LEVEL)) return c.fail(400, 'bad role');
    if (A.LEVEL[role] >= A.LEVEL[c.user.role] && c.user.role !== 'super_admin') return c.fail(403, 'cannot grant that role');
    const pe = A.passwordProblem(b.password, S); if (pe) return c.fail(400, pe);
    try { const r = db.prepare('INSERT INTO users(email,name,pass_hash,role) VALUES(?,?,?,?)').run(String(b.email).toLowerCase(), b.name, A.hashPassword(b.password, S.get('security.scrypt_cost_log2')), role); log(c.user, 'user_create', b.email, c.ip); c.send(201, { id: Number(r.lastInsertRowid) }); } catch { c.fail(409, 'email exists or invalid'); }
  });
  route('PATCH', '/api/admin/users/:id', { auth: 'admin', rate: 'admin_per_min' }, async c => {
    const t = db.prepare('SELECT * FROM users WHERE id=?').get(+c.params.id); if (!t) return c.fail(404, 'no such user');
    if (A.LEVEL[t.role] >= A.LEVEL[c.user.role] && c.user.role !== 'super_admin') return c.fail(403, 'cannot modify equal/higher role');
    const b = await c.json();
    if (b.role !== undefined) { if (!(b.role in A.LEVEL) || (A.LEVEL[b.role] >= A.LEVEL[c.user.role] && c.user.role !== 'super_admin')) return c.fail(403, 'cannot grant that role'); db.prepare('UPDATE users SET role=? WHERE id=?').run(b.role, t.id); }
    if (b.banned !== undefined) { if (t.id === c.user.id) return c.fail(400, 'cannot ban yourself'); db.prepare('UPDATE users SET banned=? WHERE id=?').run(b.banned ? 1 : 0, t.id); if (b.banned) { db.prepare('DELETE FROM sessions WHERE user_id=?').run(t.id); db.prepare('UPDATE api_tokens SET revoked=1 WHERE user_id=?').run(t.id); } }
    if (b.name) db.prepare('UPDATE users SET name=? WHERE id=?').run(String(b.name).slice(0, 80), t.id);
    if (b.daily_quota !== undefined) { const q = b.daily_quota === null || b.daily_quota === '' ? null : Math.trunc(Number(b.daily_quota)); if (q !== null && !(q >= 0)) return c.fail(400, 'daily_quota must be >= 0 (0 = unlimited) or null'); db.prepare('UPDATE users SET daily_quota=? WHERE id=?').run(q, t.id); }
    if (b.password !== undefined) { const pe = A.passwordProblem(b.password, S); if (pe) return c.fail(400, pe); db.prepare('UPDATE users SET pass_hash=? WHERE id=?').run(A.hashPassword(b.password, S.get('security.scrypt_cost_log2')), t.id); db.prepare('DELETE FROM sessions WHERE user_id=?').run(t.id); }
    if (b.kick) db.prepare('DELETE FROM sessions WHERE user_id=?').run(t.id);
    if (b.clear_chats) db.prepare('DELETE FROM conversations WHERE user_id=?').run(t.id);
    log(c.user, 'user_update', `${t.id} ${JSON.stringify({ ...b, password: b.password !== undefined ? '***' : undefined })}`, c.ip); c.send(200, { ok: true });
  });
  // Delete = anonymise: chats, files, shares, tokens and sessions are removed; the row stays so feedback/donation history keeps its integrity.
  route('DELETE', '/api/admin/users/:id', { auth: 'admin', rate: 'admin_per_min' }, async c => {
    const t = db.prepare('SELECT * FROM users WHERE id=?').get(+c.params.id); if (!t) return c.fail(404, 'no such user'); if (t.id === c.user.id) return c.fail(400, 'cannot delete yourself');
    if (A.LEVEL[t.role] >= A.LEVEL[c.user.role] && c.user.role !== 'super_admin') return c.fail(403, 'cannot modify equal/higher role');
    for (const u of db.prepare("SELECT id,path FROM uploads WHERE user_id=? AND path IS NOT NULL").all(t.id)) { try { if (app.inRoots(u.path)) fs.rmSync(path.dirname(u.path), { recursive: true, force: true }); } catch { /* best effort */ } }
    db.exec('BEGIN'); try { for (const q of ['DELETE FROM conversations WHERE user_id=?', 'DELETE FROM shares WHERE user_id=?', 'DELETE FROM sessions WHERE user_id=?', 'DELETE FROM api_tokens WHERE user_id=?', "UPDATE uploads SET status='purged', path=NULL, extract_dir=NULL WHERE user_id=?"]) db.prepare(q).run(t.id);
      db.prepare("UPDATE users SET email=?, name='deleted user', banned=1, pass_hash=?, role='user' WHERE id=?").run(`deleted-${t.id}@deleted.invalid`, 'x$' + crypto.randomBytes(8).toString('hex'), t.id); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
    log(c.user, 'user_delete', `${t.id} ${t.email}`, c.ip); c.send(200, { ok: true });
  });
  route('GET', '/api/admin/sessions', { auth: 'admin' }, async c => c.send(200, db.prepare('SELECT substr(s.id,1,12) id,u.email,s.ip,s.ua,s.expires_at FROM sessions s JOIN users u ON u.id=s.user_id ORDER BY s.created_at DESC LIMIT 200').all()));
  route('DELETE', '/api/admin/sessions/user/:id', { auth: 'admin' }, async c => { db.prepare('DELETE FROM sessions WHERE user_id=?').run(+c.params.id); log(c.user, 'sessions_revoke', c.params.id, c.ip); c.send(200, { ok: true }); });
  route('GET', '/api/admin/logs', { auth: 'viewer' }, async c => c.send(200, db.prepare('SELECT l.id,l.action,l.detail,l.ip,l.ts,u.email FROM activity_log l LEFT JOIN users u ON u.id=l.user_id ORDER BY l.id DESC LIMIT ?').all(Math.min(+c.query.limit || 100, 500))));
  route('GET', '/api/admin/stats', { auth: 'viewer' }, async c => {
    const n = t => db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
    c.send(200, { users: n('users'), uploads: n('uploads'), jobs: n('jobs'), tools: n('tools'), feedback: n('feedback'), donations_pending: db.prepare("SELECT COUNT(*) n FROM donations WHERE status='pending'").get().n, donated_thb: db.prepare("SELECT COALESCE(SUM(amount_thb),0) s FROM donations WHERE status='approved'").get().s, disk: St.diskWarning(app.dataDir, S.get('storage.warn_free_percent'), S.get('storage.block_free_percent')) });
  });
};
