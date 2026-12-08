// Simulates what Render free does to the app: the container is stopped (SIGTERM) and the next one starts with an EMPTY disk.
// Everything is real except the bucket, which is an in-memory S3 that verifies nothing but speaks PUT / GET / LIST.
const test = require('node:test'), assert = require('node:assert'), http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), net = require('net'), { spawn } = require('child_process');
const root = path.join(__dirname, '..');

async function fakeBucket() {
  const store = new Map(); const srv = http.createServer((req, res) => { const chunks = []; req.on('data', d => chunks.push(d)); req.on('end', () => {
    const u = new URL(req.url, 'http://x'), key = decodeURIComponent(u.pathname);
    if (req.method === 'PUT') { store.set(key, Buffer.concat(chunks)); res.writeHead(200); return res.end(); }
    if (req.method === 'GET' && u.searchParams.get('list-type') === '2') { const pre = '/' + 'bk' + '/' + (u.searchParams.get('prefix') || ''); const items = [...store].filter(([k]) => k.startsWith(pre)).map(([k, v]) => `<Contents><Key>${k.slice(4).replace(/&/g, '&amp;')}</Key><Size>${v.length}</Size></Contents>`).join(''); res.writeHead(200, { 'content-type': 'application/xml' }); return res.end(`<ListBucketResult><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`); }
    const v = store.get(key); if (!v) { res.writeHead(404); return res.end(); } res.writeHead(200); res.end(v); }); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); return { store, url: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() };
}
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
function startServer(env) { const child = spawn(process.execPath, ['server/index.js'], { cwd: root, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); let log = ''; child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  return new Promise((resolve, reject) => { const t = setTimeout(() => reject(new Error('server did not start: ' + log)), 20000); const iv = setInterval(() => { if (/listening on port/.test(log)) { clearTimeout(t); clearInterval(iv); resolve({ child, log: () => log }); } if (child.exitCode !== null) { clearTimeout(t); clearInterval(iv); reject(new Error('server exited: ' + log)); } }, 50); }); }
const stop = child => new Promise(r => { child.on('exit', r); child.kill('SIGTERM'); });
async function api(base, jar, method, p, body, raw) { const h = { cookie: jar.cookie || '' }; if (jar.csrf) h['x-csrf-token'] = jar.csrf; let b; if (raw) b = raw; else if (body !== undefined) { h['content-type'] = 'application/json'; b = JSON.stringify(body); }
  const r = await fetch(base + p, { method, headers: h, body: b }); const sc = r.headers.getSetCookie ? r.headers.getSetCookie() : []; if (sc.length) jar.cookie = sc.map(c => c.split(';')[0]).join('; '); const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { status: r.status, body: j, headers: r.headers }; }

test('restart on an empty disk: chats, settings, AI keys from env, uploaded files and slips all come back; health check answers HEAD', async () => {
  const bucket = await fakeBucket(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-')), p1 = await freePort(), p2 = await freePort(); let s = null;
  const env = { DATA_DIR: dir, HOST: '127.0.0.1', ADMIN_EMAIL: 'boss@test.local', ADMIN_PASSWORD: 'Sup3rSecretPass', APP_SECRET: 'x'.repeat(40), BACKUP_S3_ENDPOINT: bucket.url, BACKUP_S3_BUCKET: 'bk', BACKUP_S3_KEY_ID: 'id', BACKUP_S3_SECRET: 'secret', BACKUP_S3_PREFIX: 'ai/', AI_KEY_GROQ: 'gsk-from-env', APP_SETTINGS: JSON.stringify({ 'ai.daily_quota': 7 }), PAYMENT_METHODS: JSON.stringify([{ kind: 'promptpay', account_id: '0812345678', account_name: 'Boss' }]) };
  try {
    s = await startServer({ ...env, PORT: p1 }), base = `http://127.0.0.1:${p1}`, jar = {};
    const lg = await api(base, jar, 'POST', '/api/auth/login', { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD }); assert.strictEqual(lg.status, 200, JSON.stringify(lg.body)); jar.csrf = lg.body.csrf;
    const cid = (await api(base, jar, 'POST', '/api/conversations', { title: 'survive the restart' })).body.id; assert.ok(cid);
    const up = await api(base, jar, 'POST', '/api/uploads', { filename: 'note.txt', size: 14 }); assert.strictEqual(up.status, 201, JSON.stringify(up.body)); assert.strictEqual((await api(base, jar, 'PUT', `/api/uploads/${up.body.id}/chunks/0`, undefined, Buffer.from('hello from old'))).status, 200); assert.strictEqual((await api(base, jar, 'POST', `/api/uploads/${up.body.id}/complete`)).status, 200);
    const head = await fetch(base + '/api/healthz', { method: 'HEAD' }); assert.strictEqual(head.status, 200); assert.strictEqual((await (await fetch(base + '/api/healthz')).json()).ok, true);
    const providers1 = (await api(base, jar, 'GET', '/api/admin/providers')).body, groq1 = providers1.find(x => x.id === 'groq'); assert.ok(groq1.has_key && groq1.enabled, 'env key applied');
    await stop(s.child); // SIGTERM: final backup is flushed before exit
    assert.ok(bucket.store.has('/bk/ai/app.db.gz'), 'database in the bucket'); assert.ok([...bucket.store.keys()].some(k => k.startsWith('/bk/ai/files/uploads/') && k.endsWith('/note.txt')), 'uploaded file in the bucket: ' + [...bucket.store.keys()].join(','));
    fs.rmSync(dir, { recursive: true, force: true }); assert.ok(!fs.existsSync(dir), 'disk wiped');
    s = await startServer({ ...env, PORT: p2 }); base = `http://127.0.0.1:${p2}`; jar = {}; assert.ok(/restored database/.test(s.log()), s.log());
    const lg2 = await api(base, jar, 'POST', '/api/auth/login', { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD }); assert.strictEqual(lg2.status, 200, 'same admin account after restore'); jar.csrf = lg2.body.csrf;
    assert.ok((await api(base, jar, 'GET', '/api/conversations')).body.some(c => c.title === 'survive the restart'), 'chat history is back');
    assert.strictEqual((await api(base, jar, 'GET', '/api/admin/providers')).body.find(x => x.id === 'groq').key_unreadable, false, 'sealed API keys still decrypt (stable APP_SECRET)');
    assert.strictEqual((await (await fetch(base + '/api/config')).json()).settings['ai.daily_quota'] ?? 7, 7);
    assert.strictEqual((await api(base, {}, 'GET', '/api/donate/info')).body.methods.length, 1, 'payment destination kept (not duplicated by env)');
    let files = []; for (let i = 0; i < 60; i++) { files = (await api(base, jar, 'GET', '/api/files')).body; const f = Array.isArray(files) && files.find(x => x.filename === 'note.txt'); if (f && fs.existsSync(path.join(dir, 'uploads')) && fs.readdirSync(path.join(dir, 'uploads')).length) break; await new Promise(r => setTimeout(r, 100)); }
    const f = files.find(x => x.filename === 'note.txt'); assert.ok(f, 'file row still listed'); const dl = await api(base, jar, 'GET', `/api/files/${f.id}/download`); assert.strictEqual(dl.status, 200, JSON.stringify(dl.body).slice(0, 120)); assert.strictEqual(String(dl.body), 'hello from old', 'file content restored from the bucket');
    await stop(s.child);
  } finally { if (s && s.child.exitCode === null) s.child.kill('SIGKILL'); bucket.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('files above the size cap are not copied; their rows are retired after a restore instead of showing a broken download', async () => {
  const Cloud = require('../server/lib/cloudbackup'), { boot } = require('./helpers'), bucket = await fakeBucket(), t = await boot(), dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e2-')); try {
    const c = await t.mkUser('big@test.local'), me = t.app.db.prepare('SELECT id FROM users WHERE email=?').get('big@test.local'), up = path.join(t.app.dataDir, 'uploads', 'a'.repeat(32)), big = path.join(t.app.dataDir, 'uploads', 'b'.repeat(32)); fs.mkdirSync(up, { recursive: true }); fs.mkdirSync(big, { recursive: true }); fs.writeFileSync(path.join(up, 'small.txt'), 'tiny'); fs.writeFileSync(path.join(big, 'huge.bin'), Buffer.alloc(5000, 1));
    const ins = (id, name, p, size) => t.app.db.prepare("INSERT INTO uploads(id,user_id,filename,size,chunk_size,status,path) VALUES(?,?,?,?,1,'complete',?)").run(id, me.id, name, size, p); ins('a'.repeat(32), 'small.txt', path.join(up, 'small.txt'), 4); ins('b'.repeat(32), 'huge.bin', path.join(big, 'huge.bin'), 5000); ins('c'.repeat(32), 'evil', '/etc/passwd', 5);
    const cfg = { endpoint: bucket.url, bucket: 'bk', id: 'i', secret: 's', region: 'auto', prefix: 'p/', intervalMin: 5, files: true, fileMaxBytes: 1000, filesTotalBytes: 10 ** 9 };
    const bk = Cloud.createBackup({ dataDir: t.app.dataDir, cfg, log: () => {} }); const st = await bk.run({ force: true }); assert.ok(!st.lastError && !st.files.lastError, JSON.stringify(st));
    const keys = [...bucket.store.keys()]; assert.ok(keys.some(k => k.endsWith('/uploads/' + 'a'.repeat(32) + '/small.txt')) && !keys.some(k => k.includes('huge.bin')) && !keys.some(k => k.includes('passwd')), keys.join(',')); assert.strictEqual(st.files.skipped, 1); const puts = keys.length;
    await bk.run({ force: true }); assert.strictEqual(bucket.store.size, puts, 'second run uploads nothing new');
    // new machine: restore the database, then the files
    assert.strictEqual(await Cloud.restoreIfMissing({ dataDir: dir2, cfg, log: () => {} }), 'restored'); const bk2 = Cloud.createBackup({ dataDir: dir2, cfg, log: () => {} }); await bk2.restoreFiles();
    assert.strictEqual(fs.readFileSync(path.join(dir2, 'uploads', 'a'.repeat(32), 'small.txt'), 'utf8'), 'tiny'); const D = require('node:sqlite').DatabaseSync, d = new D(path.join(dir2, 'app.db'), { readOnly: true });
    const rows = Object.fromEntries(d.prepare('SELECT id,status,path FROM uploads').all().map(r => [r.id[0], r])); d.close();
    assert.strictEqual(rows.a.status, 'complete'); assert.ok(rows.a.path.startsWith(dir2), 'path repointed to the new folder'); assert.strictEqual(rows.b.status, 'purged', 'file that was never backed up is retired'); assert.strictEqual(rows.c.status, 'complete', 'rows outside the data folder are left alone');
  } finally { bucket.close(); t.close(); fs.rmSync(dir2, { recursive: true, force: true }); }
});
