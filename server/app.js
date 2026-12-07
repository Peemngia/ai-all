// Zero-dependency HTTP core (node:http) so the server runs without npm install.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { open, migrate } = require('./db');
const { Settings, seed, RETIRED } = require('./lib/settings');
const { RateLimiter, headers, csrfOk } = require('./lib/security');
const A = require('./lib/auth');
const { loadKey } = require('./lib/secure-store');
const { JobWorker } = require('./lib/jobs'), { Providers } = require('./lib/providers');

// FREE ONLY gate (from the old AI Hub): refuse to start when env vars of paid third-party services are present, unless the operator opts in.
const PAID_ENV = ['STRIPE_SECRET_KEY', 'STRIPE_API_KEY', 'OMISE_SECRET_KEY', 'TWOC2P_SECRET', 'RUNWAY_API_KEY', 'ELEVENLABS_API_KEY', 'TWILIO_AUTH_TOKEN', 'SENDGRID_API_KEY', 'AZURE_SPEECH_KEY'];
function paidEnvFound(env = process.env) { return env.ALLOW_PAID_TOOLS === 'true' ? [] : PAID_ENV.filter(k => env[k]); }
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };

function createApp({ dataDir = path.resolve(process.env.DATA_DIR || './data'), dbFile } = {}) {
  const paid = paidEnvFound(); if (paid.length) throw new Error(`FREE ONLY: paid-service variables found (${paid.join(', ')}). Remove them, or set ALLOW_PAID_TOOLS=true if intended.`);
  const db = open(dbFile || path.join(dataDir, 'app.db')); migrate(db); seed(db); require('./lib/payments').importLegacy(db, RETIRED); // old flat donate.* destinations -> payment_methods (once)
  const S = new Settings(db), limiter = new RateLimiter(), routes = [];
  const key = loadKey(path.join(dataDir, S.get('slip.key_file')));
  const app = { db, S, dataDir, key, limiter, routes, webRoutes: [] };
  app.providers = new Providers(db, S, key); app.providers.seed();
  app.web = (prefix, fn) => app.webRoutes.push({ prefix, fn }); // non-/api GET handlers (share pages, signed downloads)
  app.log = (user, action, detail, ip) => db.prepare('INSERT INTO activity_log(user_id,action,detail,ip) VALUES(?,?,?,?)').run(user ? user.id : null, action, detail ? String(detail).slice(0, 500) : null, S.get('security.log_ip') ? ip : null);
  // route(method, pattern, {auth:false|'user'|'viewer'|'editor'|'admin'|'super_admin', rate:'settingSuffix'}, handler)
  app.route = (method, pattern, opts, fn) => { const keys = []; const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$'); routes.push({ method, re, keys, opts, fn }); };
  app.worker = new JobWorker(db, S, dataDir);
  require('./routes/core')(app); require('./routes/content')(app); require('./routes/files')(app); require('./routes/ai')(app); require('./routes/ai-admin')(app); require('./routes/status')(app); require('./routes/payments')(app); require('./routes/community')(app);

  const seen = new Map();
  async function handle(req, res) {
    const ip = (S.get('security.trust_proxy') && req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    const https = req.headers['x-forwarded-proto'] === 'https' && S.get('security.trust_proxy');
    for (const [k, v] of Object.entries(headers(S, https))) res.setHeader(k, v);
    if (req.url.split('?')[0] === '/preview.html') { res.setHeader('X-Frame-Options', 'SAMEORIGIN'); res.setHeader('Content-Security-Policy', "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; frame-ancestors 'self'"); }
    const url = new URL(req.url, 'http://x'), cookies = Object.fromEntries((req.headers.cookie || '').split(/;\s*/).filter(Boolean).map(c => { const i = c.indexOf('='), v = c.slice(i + 1); let d = v; try { d = decodeURIComponent(v); } catch { /* malformed cookie value: keep raw, never 500 */ } return [c.slice(0, i), d]; }));
    const ctx = { req, res, url, query: Object.fromEntries(url.searchParams), ip, cookies, user: null, session: null, params: {} };
    ctx.send = (status, body, type = 'application/json') => { res.writeHead(status, { 'Content-Type': type + (type.startsWith('text') || type === 'application/json' ? '; charset=utf-8' : '') }); res.end(type === 'application/json' ? JSON.stringify(body) : body); };
    ctx.fail = (status, message) => ctx.send(status, { error: message });
    ctx.raw = (limit) => new Promise((resolve, reject) => { const parts = []; let n = 0, over = false; req.on('data', d => { n += d.length; if (n > limit) { if (!over) { over = true; parts.length = 0; reject(Object.assign(new Error('body too large'), { status: 413 })); } } else if (!over) parts.push(d); }); req.on('end', () => { if (!over) resolve(Buffer.concat(parts)); }); req.on('error', reject); });
    ctx.json = async () => { const b = await ctx.raw(S.get('security.body_limit_json_bytes')); try { const v = b.length ? JSON.parse(b) : {}; return v !== null && typeof v === 'object' ? v : {}; } catch { throw Object.assign(new Error('invalid JSON'), { status: 400 }); } };
    ctx.setCookie = (n, v, o = {}) => res.setHeader('Set-Cookie', [...(res.getHeader('Set-Cookie') || []), `${n}=${encodeURIComponent(v)}; Path=/; SameSite=${S.get('security.cookie_samesite')}; ${o.httpOnly === false ? '' : 'HttpOnly; '}${S.get('security.cookie_secure') || https ? 'Secure; ' : ''}Max-Age=${o.maxAge ?? S.get('security.session_ttl_hours') * 3600}`]);
    try {
      const auth = req.headers.authorization || ''; let bearer = false;
      if (auth.startsWith('Bearer ') && S.get('security.api_tokens_enabled')) { ctx.user = A.tokenUser(db, auth.slice(7)); bearer = true; }
      else if (cookies.sid) { const r = A.sessionUser(db, cookies.sid); if (r) { ctx.user = r; ctx.session = r; } }
      if (ctx.user) { const n = Date.now(); if (n - (seen.get(ctx.user.id) || 0) > 60e3) { seen.set(ctx.user.id, n); db.prepare('UPDATE users SET last_seen=unixepoch() WHERE id=?').run(ctx.user.id); } }
      if (url.pathname.startsWith('/api/admin/')) { const allow = S.get('security.admin_ip_allowlist'); if (Array.isArray(allow) && allow.length && !/^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(ip) && !allow.includes(ip.replace(/^::ffff:/, ''))) return ctx.fail(403, 'admin is not reachable from this address'); }
      if (S.get('rate.enabled') && url.pathname.startsWith('/api/')) { const l = limiter.hit(`g:${ip}`, S.get('rate.global_per_min'), S.get('rate.global_per_min') * S.get('rate.burst_multiplier')); if (!l.ok) { res.setHeader('Retry-After', l.retryAfter); return ctx.fail(429, 'rate limited'); } }
      if (url.pathname.startsWith('/api/')) {
        const r = routes.find(r => r.method === req.method && r.re.test(url.pathname));
        if (!r) return ctx.fail(404, 'not found');
        const m = r.re.exec(url.pathname); r.keys.forEach((k, i) => ctx.params[k] = decodeURIComponent(m[i + 1]));
        if (S.get('app.maintenance_mode') && !(ctx.user && A.can(ctx.user.role, 'admin')) && r.opts.auth !== false) return ctx.fail(503, S.get('app.maintenance_message'));
        if (r.opts.auth) { if (!ctx.user) return ctx.fail(401, 'login required'); if (!A.can(ctx.user.role, r.opts.auth === 'user' ? 'user' : r.opts.auth)) return ctx.fail(403, 'forbidden'); }
        if (S.get('security.csrf_enabled') && !csrfOk(req.method, ctx.session, req.headers['x-csrf-token'], bearer) && !(r.opts.csrfExempt)) return ctx.fail(403, 'bad csrf token');
        if (r.opts.rate && S.get('rate.enabled')) { const per = S.get(`rate.${r.opts.rate}`), unit = /hour/.test(r.opts.rate) ? 60 : 1; // bucket capacity is the full quota (per hour or per minute); only the refill rate is per-minute
        const l = limiter.hit(`${r.opts.rate}:${ctx.user ? 'u' + ctx.user.id : ip}`, per / unit, Math.max(1, Math.ceil(per * S.get('rate.burst_multiplier')))); if (!l.ok) { res.setHeader('Retry-After', l.retryAfter); return ctx.fail(429, 'rate limited'); } }
        return await r.fn(ctx);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return ctx.fail(405, 'method not allowed');
      const web = app.webRoutes.find(w => url.pathname.startsWith(w.prefix)); if (web) return await web.fn(ctx);
      let rel = decodeURIComponent(url.pathname); if (rel === '/') rel = '/index.html'; if (rel === '/admin') rel = '/admin.html';
      let file; if (rel === '/vendor/jsQR.js') file = path.join(__dirname, '..', 'node_modules', 'jsqr', 'dist', 'jsQR.js');
      else { file = path.resolve(__dirname, '..', 'public', '.' + rel); if (!file.startsWith(path.resolve(__dirname, '..', 'public') + path.sep)) return ctx.fail(400, 'bad path'); }
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return ctx.fail(404, 'not found');
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' }); const rs = fs.createReadStream(file); rs.on('error', () => res.destroy()); rs.pipe(res);
    } catch (e) { if (e.status === 413) res.setHeader('Connection', 'close'); if (!res.headersSent) ctx.fail(e.status || 500, e.status ? e.message : 'internal error'); if (!e.status) console.error(e); }
  }
  const server = http.createServer(handle);
  // bootstrap super admin
  if (!db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
    const email = process.env.ADMIN_EMAIL || 'admin@localhost', pw = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url') + '1a';
    db.prepare("INSERT INTO users(email,name,pass_hash,role) VALUES(?,?,?,'super_admin')").run(email, 'Admin', A.hashPassword(pw, S.get('security.scrypt_cost_log2')));
    if (!process.env.ADMIN_PASSWORD) app.firstRun = { email, password: pw }; // desktop shell shows this in a dialog
    if (!process.env.ADMIN_PASSWORD) console.log(`\n  First-run admin created\n  email: ${email}\n  password: ${pw}\n  (random password - generated on first start)\n`);
  }
  require('./lib/seed-tools')(db);
  // Hourly housekeeping: retention for prompt log / activity log / shares / attachment copies, plus the nightly backup the settings describe.
  app.backupNow = () => { const dir = path.resolve(dataDir, S.get('backup.dir')); fs.mkdirSync(dir, { recursive: true }); const out = path.join(dir, `app-${new Date().toISOString().replace(/[:.]/g, '-')}.db`); db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
    const all = fs.readdirSync(dir).filter(f => /^app-.*\.db$/.test(f)).sort(); for (const f of all.slice(0, Math.max(0, all.length - S.get('backup.keep')))) fs.rmSync(path.join(dir, f), { force: true }); return out; };
  app.purgeAiLog = ({ days, all = false, what = 'all' } = {}) => {
    const cut = all ? Infinity : Math.floor(Date.now() / 1000) - days * 86400, res = { logs: 0, files: 0 };
    if (what !== 'files') res.logs = Number(db.prepare('DELETE FROM ai_log WHERE ts<?').run(all ? 2 ** 53 : cut).changes);
    if (what !== 'logs') { const dir = path.join(dataDir, 'ai-attachments'); if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) { const p = path.join(dir, f); try { if (all || fs.statSync(p).mtimeMs / 1000 < cut) { fs.rmSync(p, { force: true }); res.files++; } } catch { /* vanished */ } } }
    return res; };
  app.housekeeping = () => {
    try { const d = S.get('ai.retention_days'); if (d > 0) app.purgeAiLog({ days: d }); const l = S.get('security.log_retention_days'); if (l > 0) db.prepare('DELETE FROM activity_log WHERE ts<?').run(Math.floor(Date.now() / 1000) - l * 86400); app.purgeShares(); } catch (e) { console.error('housekeeping:', e.message); }
    try { if (S.get('backup.enabled') && new Date().getHours() === S.get('backup.hour_local')) { const dir = path.resolve(dataDir, S.get('backup.dir')), last = fs.existsSync(dir) ? Math.max(0, ...fs.readdirSync(dir).map(f => fs.statSync(path.join(dir, f)).mtimeMs)) : 0; if (Date.now() - last > 20 * 3600e3) app.backupNow(); } } catch (e) { console.error('backup:', e.message); } };
  app.start = (port = +process.env.PORT || 3000, host = process.env.HOST || '127.0.0.1') => new Promise(r => {
    server.listen(port, host, () => { app.worker.start(); app.timers = [
      setInterval(() => { limiter.sweep(S.get('rate.bucket_ttl_sec') * 1000); db.prepare('DELETE FROM sessions WHERE expires_at<unixepoch()').run(); require('./lib/donate').purgeExpired(db); app.cleanupUploads(); app.purgeTrash(); app.housekeeping(); }, 3600e3),
      setInterval(() => app.checkAllTools().catch(() => {}), S.get('catalog.health_interval_min') * 60e3),
      setInterval(() => { if (S.get('status.auto_check') && Date.now() - app.status.lastRun >= S.get('status.interval_min') * 60e3) app.checkProviders().catch(e => console.error('status:', e.message)); }, 30e3)];
      app.timers.forEach(t => t.unref()); if (S.get('status.auto_check')) setTimeout(() => app.checkProviders().catch(() => {}), 2500).unref(); r(server.address().port); });
  });
  app.stop = () => { app.worker.stop(); (app.timers || []).forEach(clearInterval); server.close(); db.close(); };
  return app;
}
module.exports = { createApp, paidEnvFound, PAID_ENV };
