const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path');
const { boot } = require('./helpers');

test('per-hour rate limits allow the full hourly quota, then block', async () => {
  const t = await boot(); try {
    t.app.S.set('rate.enabled', true); t.app.S.set('rate.register_per_hour', 5); t.app.S.set('rate.burst_multiplier', 1);
    const codes = [];
    for (let i = 0; i < 7; i++) codes.push((await t.client()('POST', '/api/auth/register', { email: `r${i}@test.local`, name: 'r', password: 'Passw0rdPassw0rd' })).status);
    assert.deepStrictEqual(codes.slice(0, 5), [201, 201, 201, 201, 201], 'first 5 within the hour must succeed (was: only 1)');
    assert.ok(codes.slice(5).every(c => c === 429), 'beyond the quota is rate limited');
  } finally { t.close(); }
});

test('malformed cookie and non-object JSON bodies never cause a 500', async () => {
  const t = await boot(); try {
    assert.strictEqual((await fetch(t.base + '/', { headers: { cookie: 'x=%E0%A4%A' } })).status, 200);
    assert.strictEqual((await fetch(t.base + '/api/config', { headers: { cookie: 'sid=%' } })).status, 200);
    for (const body of ['null', '5', '"s"', '[]']) {
      const r = await fetch(t.base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      assert.strictEqual(r.status, 401, `body ${body}`);
    }
  } finally { t.close(); }
});

test('split job output: list parts and download one, reject traversal', async () => {
  const t = await boot(); try {
    const u = await t.mkUser('s@test.local'), id = t.app.db.prepare("SELECT id FROM users WHERE email='s@test.local'").get().id;
    const dir = path.join(t.app.dataDir, 'outputs', 'j'.padEnd(32, '0')); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'part_000.mp4'), 'AAA'); fs.writeFileSync(path.join(t.app.dataDir, 'secret.txt'), 'nope');
    const jid = 'a'.repeat(32); t.app.db.prepare("INSERT INTO jobs(id,user_id,type,params,input_upload,status,output) VALUES(?,?,?,?,?,'done',?)").run(jid, id, 'split', '{}', 'x', dir);
    assert.deepStrictEqual((await u('GET', `/api/jobs/${jid}/download`)).body, { files: ['part_000.mp4'] });
    const one = await u('GET', `/api/jobs/${jid}/download?file=part_000.mp4`); assert.strictEqual(one.status, 200); assert.strictEqual(one.body, 'AAA');
    assert.strictEqual((await u('GET', `/api/jobs/${jid}/download?file=${encodeURIComponent('../../secret.txt')}`)).status, 404);
  } finally { t.close(); }
});

test('first-run admin credentials are exposed to the desktop shell when no ADMIN_PASSWORD is set', async () => {
  const os = require('os'), saved = process.env.ADMIN_PASSWORD; delete process.env.ADMIN_PASSWORD;
  const { createApp } = require('../server/app'), log = console.log; console.log = () => {};
  try { const app = createApp({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'fap-')) }); assert.ok(app.firstRun && app.firstRun.password.length >= 10); app.stop(); }
  finally { console.log = log; if (saved) process.env.ADMIN_PASSWORD = saved; }
});
