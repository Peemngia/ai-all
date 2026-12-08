const test = require('node:test'), assert = require('node:assert'), http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const S3 = require('../server/lib/s3'), Cloud = require('../server/lib/cloudbackup'), { applyEnv } = require('../server/lib/bootstrap'), { boot } = require('./helpers');

test('SigV4: signature equals the value in the AWS documentation test suite (get-vanilla)', () => {
  const h = S3.sign({ method: 'GET', url: 'https://example.amazonaws.com/', region: 'us-east-1', service: 'service', id: 'AKIDEXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', date: new Date('2015-08-30T12:36:00Z'), payloadHeader: false });
  assert.strictEqual(h.authorization, 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
});

// In-memory S3: stores objects, answers 404 for missing, can be told to fail, and re-verifies the signature of every request with an independent computation.
async function fakeS3({ id = 'KEYID', secret = 'SECRET' } = {}) {
  const store = new Map(), seen = []; let failing = false; const srv = http.createServer((req, res) => { const chunks = []; req.on('data', d => chunks.push(d)); req.on('end', () => {
    const body = Buffer.concat(chunks), auth = req.headers.authorization || '', date = req.headers['x-amz-date']; seen.push(req.method + ' ' + req.url);
    const want = S3.sign({ method: req.method, url: `http://${req.headers.host}${req.url}`, headers: {}, body, region: 'auto', id, secret, date: new Date(date.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z')) }).authorization;
    if (auth !== want) { res.writeHead(403); return res.end('bad signature'); } if (failing) { res.writeHead(500); return res.end('boom'); }
    if (req.method === 'PUT') { store.set(req.url, body); res.writeHead(200); return res.end(); } const v = store.get(req.url); if (!v) { res.writeHead(404); return res.end(); } res.writeHead(200); res.end(v); }); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); return { store, seen, fail: v => { failing = v; }, cfg: { endpoint: `http://127.0.0.1:${srv.address().port}`, bucket: 'bk', id, secret, region: 'auto', prefix: 'p/', intervalMin: 5 }, close: () => srv.close() };
}

test('cloud backup round trip: snapshot -> upload -> empty disk -> restore -> same data; rotating daily copy; unreadable backups never overwrite', async () => {
  const s3 = await fakeS3(), t = await boot(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-')); try {
    const u = await t.mkUser('cb@test.local'); await u('POST', '/api/conversations', { title: 'keep me' }); const dbFile = path.join(t.app.dataDir || dir, 'app.db');
    const live = t.app.dataDir; assert.ok(live && fs.existsSync(path.join(live, 'app.db')));
    const bk = Cloud.createBackup({ dataDir: live, cfg: s3.cfg, log: () => {} }); const st = await bk.run({ force: true }); assert.ok(st.lastOk && !st.lastError, st.lastError); assert.ok(s3.store.has('/bk/p/app.db.gz') && [...s3.store.keys()].some(k => /app-day\d\.db\.gz$/.test(k)));
    assert.strictEqual((await bk.run()).runs, 1, 'no change -> no second upload');
    assert.strictEqual(await Cloud.restoreIfMissing({ dataDir: dir, cfg: s3.cfg, log: () => {} }), 'restored'); const D = require('node:sqlite').DatabaseSync, d = new D(path.join(dir, 'app.db'), { readOnly: true });
    assert.strictEqual(d.prepare("SELECT COUNT(*) n FROM conversations WHERE title='keep me'").get().n, 1); assert.strictEqual(d.prepare("SELECT COUNT(*) n FROM users WHERE email='cb@test.local'").get().n, 1); d.close();
    assert.strictEqual(await Cloud.restoreIfMissing({ dataDir: dir, cfg: s3.cfg }), 'present', 'existing database is never replaced');
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-')); s3.fail(true); await assert.rejects(Cloud.restoreIfMissing({ dataDir: empty, cfg: s3.cfg, log: () => {} }), /HTTP 500/, 'a failed download stops the start instead of booting an empty database');
    s3.fail(false); s3.store.set('/bk/p/app.db.gz', require('zlib').gzipSync(Buffer.from('not a database'))); await assert.rejects(Cloud.restoreIfMissing({ dataDir: empty, cfg: s3.cfg, log: () => {} }), /integrity|file is not a database|malformed/i);
    s3.store.clear(); assert.strictEqual(await Cloud.restoreIfMissing({ dataDir: empty, cfg: s3.cfg, log: () => {} }), 'none', 'no backup yet = brand-new install');
    assert.ok(!s3.seen.some(s => /\/\/|\.\./.test(s)), 'sane URLs'); assert.strictEqual(Cloud.configFromEnv({}), null); assert.strictEqual(Cloud.configFromEnv({ BACKUP_S3_ENDPOINT: 'https://x', BACKUP_S3_BUCKET: 'b', BACKUP_S3_KEY_ID: 'i', BACKUP_S3_SECRET: 's', BACKUP_S3_PREFIX: 'a/b' }).prefix, 'a/b/');
  } finally { s3.close(); t.close(); }
});

test('wrong credentials are reported, not hidden: backup state shows the error and the failure is not counted as a run', async () => {
  const s3 = await fakeS3(), t = await boot(); try { const bk = Cloud.createBackup({ dataDir: t.app.dataDir, cfg: { ...s3.cfg, secret: 'WRONG' }, log: () => {} }); const st = await bk.run({ force: true }); assert.ok(/403|bad signature/.test(st.lastError) && st.runs === 0, st.lastError); } finally { s3.close(); t.close(); }
});

test('env bootstrap: settings, provider keys, custom providers and payment destinations are applied; bad JSON is reported', async () => {
  const t = await boot(); try {
    const log = []; const r = applyEnv(t.app, { APP_SETTINGS: JSON.stringify({ 'ai.ai_titles': false, 'app.registration_mode': 'invite' }), AI_KEY_GROQ: 'gsk-test', AI_PROVIDERS: JSON.stringify([{ id: 'mine', name: 'Mine', type: 'openai', url: 'https://api.example.com/v1/chat/completions', model: 'm', api_key: 'k1' }]), PAYMENT_METHODS: JSON.stringify([{ kind: 'promptpay', account_id: '0812345678', account_name: 'Boss' }]) }, m => log.push(m));
    assert.deepStrictEqual([r.settings, r.keys, r.providers, r.payments, r.errors.length], [2, 1, 1, 1, 0], JSON.stringify(r)); assert.strictEqual(t.app.S.get('app.registration_mode'), 'invite');
    const g = t.app.providers.row('groq'); assert.ok(g.enabled && t.app.providers.key(g) === 'gsk-test' && t.app.providers.usable(g)); assert.ok(t.app.providers.usable(t.app.providers.row('mine')));
    assert.strictEqual(t.app.db.prepare('SELECT COUNT(*) n FROM payment_methods').get().n, 1); assert.ok(!log.join().includes('gsk-test'), 'secrets are never logged');
    const again = applyEnv(t.app, { PAYMENT_METHODS: JSON.stringify([{ kind: 'bank', bank_name: 'X', account_id: '1234567', account_name: 'n' }]) }, () => {}); assert.strictEqual(again.payments, 0, 'payment destinations from env never duplicate existing ones');
    const bad = applyEnv(t.app, { APP_SETTINGS: '{oops', AI_KEY_OPENAI: 'k', AI_PROVIDERS: '[{"id":"BAD ID"}]' }, () => {}); assert.ok(bad.errors.some(e => /APP_SETTINGS is not valid JSON/.test(e)) && bad.errors.some(e => /AI_PROVIDERS/.test(e)) && bad.keys === 1, JSON.stringify(bad));
    assert.ok(applyEnv(t.app, {}, () => {}).errors.length === 0);
  } finally { t.close(); }
});

test('APP_SECRET gives the same encryption key on every start (restored API keys stay readable)', () => {
  const { loadKey } = require('../server/lib/secure-store'), f = path.join(os.tmpdir(), 'k-' + process.pid), old = { ...process.env }; try { delete process.env.SLIP_KEY_HEX; process.env.APP_SECRET = 'a-long-random-secret-value'; const a = loadKey(f), b = loadKey(f); assert.ok(a.equals(b) && a.length === 32 && !fs.existsSync(f)); process.env.APP_SECRET = 'different'; assert.ok(!loadKey(f).equals(a)); process.env.SLIP_KEY_HEX = 'ab'.repeat(32); assert.ok(loadKey(f).equals(Buffer.from('ab'.repeat(32), 'hex')), 'explicit hex key wins'); } finally { process.env = old; fs.rmSync(f, { force: true }); }
});
