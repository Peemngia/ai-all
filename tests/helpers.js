const { createApp } = require('../server/app'); const os = require('os'), path = require('path'), fs = require('fs');
async function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fap-')); process.env.ADMIN_EMAIL = 'root@test.local'; process.env.ADMIN_PASSWORD = 'Sup3rSecretPass';
  const app = createApp({ dataDir: dir }); app.S.set('security.scrypt_cost_log2', 12); app.S.set('rate.enabled', false); app.S.set('status.auto_check', false); app.S.set('ai.ai_titles', false);
  const port = await app.start(0), base = `http://127.0.0.1:${port}`;
  const client = () => { let cookie = '', csrf = '';
    const call = async (method, p, body, headers = {}) => { const raw = body instanceof Buffer; const r = await fetch(base + p, { method, headers: { ...(raw ? {} : body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-csrf-token': csrf } : {}), ...headers }, body: raw ? body : body ? JSON.stringify(body) : undefined });
      const sc = r.headers.getSetCookie?.() || []; for (const c of sc) { const [kv] = c.split(';'); if (kv.startsWith('sid=')) cookie = kv; if (kv.startsWith('csrf=')) csrf = decodeURIComponent(kv.slice(5)); }
      const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { status: r.status, body: j }; };
    call.login = async (e, p) => { const r = await call('POST', '/api/auth/login', { email: e, password: p }); csrf = r.body.csrf || csrf; return r; };
    call.noCsrf = () => { csrf = ''; }; return call; };
  const mkUser = async (email, role = 'user') => { const c = client(); await c('POST', '/api/auth/register', { email, name: email.split('@')[0], password: 'Passw0rdPassw0rd' }); if (role !== 'user') app.db.prepare('UPDATE users SET role=? WHERE email=?').run(role, email); await c.login(email, 'Passw0rdPassw0rd'); return c; };
  return { app, base, client, mkUser, close: () => app.stop() };
}
module.exports = { boot };
