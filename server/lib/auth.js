const crypto = require('crypto');
const LEVEL = { user: 0, viewer: 1, editor: 2, admin: 3, super_admin: 4 };
const can = (role, min) => (LEVEL[role] ?? -1) >= LEVEL[min];
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
function hashPassword(pw, log2 = 15) {
  const salt = crypto.randomBytes(16), N = 2 ** log2;
  const h = crypto.scryptSync(pw, salt, 64, { N, r: 8, p: 1, maxmem: 256 * N * 8 });
  return `scrypt$${log2}$${salt.toString('hex')}$${h.toString('hex')}`;
}
// Accounts imported from the old AI Hub keep their original "legacy$<salt>$<hex>" scrypt(32) hash until the first successful login,
// when the login route upgrades them to the current format (needsRehash).
const needsRehash = stored => String(stored).startsWith('legacy$');
function verifyPassword(pw, stored) {
  if (needsRehash(stored)) { const [, salt, hash] = String(stored).split('$'), h = crypto.scryptSync(pw, salt || '', 32), b = Buffer.from(hash || '', 'hex'); return b.length === h.length && crypto.timingSafeEqual(h, b); }
  const [alg, log2, salt, hash] = String(stored).split('$'); if (alg !== 'scrypt') return false;
  const N = 2 ** +log2, h = crypto.scryptSync(pw, Buffer.from(salt, 'hex'), 64, { N, r: 8, p: 1, maxmem: 256 * N * 8 });
  return crypto.timingSafeEqual(h, Buffer.from(hash, 'hex'));
}
function passwordProblem(pw, S) {
  if (typeof pw !== 'string' || pw.length < S.get('security.password_min_len')) return `password must be at least ${S.get('security.password_min_len')} characters`;
  if (S.get('security.password_require_mix') && !(/[a-z]/i.test(pw) && /\d/.test(pw))) return 'password needs letters and digits';
  return null;
}
function createSession(db, S, userId, ip, ua) {
  const sid = crypto.randomBytes(32).toString('base64url'), csrf = crypto.randomBytes(24).toString('base64url');
  db.prepare('INSERT INTO sessions(id,user_id,csrf,ip,ua,expires_at) VALUES(?,?,?,?,?,?)').run(sha(sid), userId, csrf, ip, String(ua || '').slice(0, 200), Math.floor(Date.now() / 1000) + S.get('security.session_ttl_hours') * 3600);
  db.prepare('DELETE FROM sessions WHERE user_id=? AND id NOT IN (SELECT id FROM sessions WHERE user_id=? ORDER BY created_at DESC LIMIT ?)').run(userId, userId, S.get('security.max_sessions_per_user'));
  return { sid, csrf };
}
function sessionUser(db, sid) {
  if (!sid) return null;
  const r = db.prepare('SELECT s.id sid_hash, s.csrf, u.id, u.email, u.name, u.role, u.banned FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id=? AND s.expires_at>unixepoch()').get(sha(sid));
  return r && !r.banned ? r : null;
}
function tokenUser(db, bearer) {
  const h = sha(bearer), r = db.prepare('SELECT u.id,u.email,u.name,u.role,u.banned,t.id tid FROM api_tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=? AND t.revoked=0').get(h);
  if (!r || r.banned) return null; db.prepare('UPDATE api_tokens SET last_used=unixepoch() WHERE id=?').run(r.tid); return r;
}
const newApiToken = () => 'pat_' + crypto.randomBytes(24).toString('base64url');
module.exports = { LEVEL, can, sha, hashPassword, verifyPassword, needsRehash, passwordProblem, createSession, sessionUser, tokenUser, newApiToken };
