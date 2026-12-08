const test = require('node:test'), assert = require('node:assert'); const { boot } = require('./helpers'); const J = require('../server/lib/jobs'); const { Settings, seed } = require('../server/lib/settings'); const { open, migrate } = require('../server/db');
test('auth: CSRF enforced for cookie sessions, bearer tokens bypass it, bans kill sessions', async () => {
  const t = await boot(); try {
    const u = await t.mkUser('a@test.local'); assert.strictEqual((await u('GET', '/api/auth/me')).body.user.email, 'a@test.local');
    u.noCsrf(); assert.strictEqual((await u('POST', '/api/tokens', { name: 'x' })).status, 403);
    await u.login('a@test.local', 'Passw0rdPassw0rd'); const tok = (await u('POST', '/api/tokens', { name: 'cli' })).body.token; assert.match(tok, /^pat_/);
    const r = await fetch(t.base + '/api/tokens', { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: '{"name":"y"}' }); assert.strictEqual(r.status, 201);
    assert.strictEqual((await t.client()('POST', '/api/auth/login', { email: 'a@test.local', password: 'wrong' })).status, 401);
    const admin = t.client(); await admin.login('root@test.local', 'Sup3rSecretPass'); const id = t.app.db.prepare("SELECT id FROM users WHERE email='a@test.local'").get().id;
    assert.strictEqual((await admin('PATCH', `/api/admin/users/${id}`, { banned: true })).status, 200); assert.strictEqual((await u('GET', '/api/auth/me')).body.user, null);
    assert.strictEqual((await fetch(t.base + '/api/tokens', { headers: { Authorization: 'Bearer ' + tok } })).status, 401);
  } finally { t.close(); }
});
test('RBAC matrix: user < viewer < editor < admin < super_admin', async () => {
  const t = await boot(); try {
    const user = await t.mkUser('u@test.local'), viewer = await t.mkUser('v@test.local', 'viewer'), editor = await t.mkUser('e@test.local', 'editor'), admin = await t.mkUser('ad@test.local', 'admin'); const sup = t.client(); await sup.login('root@test.local', 'Sup3rSecretPass');
    const s = async (c, m, p, b) => (await c(m, p, b)).status; const put = { key: 'app.name', value: 'X' };
    assert.deepStrictEqual([await s(user, 'GET', '/api/admin/settings'), await s(viewer, 'GET', '/api/admin/settings'), await s(viewer, 'PUT', '/api/admin/settings', put), await s(editor, 'PUT', '/api/admin/settings', put), await s(admin, 'PUT', '/api/admin/settings', put)], [403, 200, 403, 403, 200]);
    assert.strictEqual(await s(admin, 'POST', '/api/admin/users', { email: 'n@test.local', name: 'n', password: 'Passw0rdPassw0rd', role: 'admin' }), 403); // cannot mint peers
    assert.strictEqual(await s(sup, 'POST', '/api/admin/users', { email: 'n@test.local', name: 'n', password: 'Passw0rdPassw0rd', role: 'admin' }), 201);
    assert.strictEqual(await s(admin, 'POST', '/api/admin/storage/migrate', { target: '/tmp/x' }), 403);
    assert.strictEqual(await s(editor, 'GET', '/api/admin/donations'), 200); assert.strictEqual(await s(viewer, 'GET', '/api/admin/donations'), 403);
    assert.strictEqual((await admin('PUT', '/api/admin/settings', { key: 'theme.accent', value: 'orange' })).status, 400); // typed validation
    assert.strictEqual((await t.client()('GET', '/api/config')).body.settings['app.name'], 'X'); // public config reflects change, secrets never public
    assert.ok(!Object.keys((await t.client()('GET', '/api/config')).body.settings).includes('ai.api_key'));
  } finally { t.close(); }
});
test('feedback: one vote per user, duplicate detection (FTS5, Thai too), status workflow, moderation, roadmap', async () => {
  const t = await boot(); try {
    const a = await t.mkUser('a@test.local'), b = await t.mkUser('b@test.local'), ed = await t.mkUser('e@test.local', 'editor');
    const id = (await a('POST', '/api/feedback', { kind: 'feature', title: 'Dark mode for the admin panel', body: 'please' })).body.id;
    const sim = (await a('GET', '/api/feedback/similar?title=' + encodeURIComponent('admin panel dark theme'))).body; assert.ok(sim.some(x => x.id === id));
    const th = (await a('POST', '/api/feedback', { kind: 'feature', title: 'อยากได้ปุ่มส่งออกเป็น PDF', body: 'ครับ' })).body.id; assert.ok((await a('GET', '/api/feedback/similar?title=' + encodeURIComponent('ส่งออกเป็น PDF'))).body.some(x => x.id === th));
    assert.strictEqual((await b('POST', `/api/feedback/${id}/vote`)).body.votes, 2); assert.strictEqual((await b('POST', `/api/feedback/${id}/vote`)).body.counted, false); assert.strictEqual((await b('GET', `/api/feedback/${id}`)).body.votes, 2);
    await b('DELETE', `/api/feedback/${id}/vote`); assert.strictEqual((await a('GET', `/api/feedback/${id}`)).body.votes, 1);
    assert.strictEqual((await a('PATCH', `/api/feedback/${id}/status`, { status: 'done' })).status, 403); assert.strictEqual((await ed('PATCH', `/api/feedback/${id}/status`, { status: 'done' })).status, 200);
    assert.strictEqual((await ed('PATCH', `/api/feedback/${id}/status`, { status: 'declined' })).status, 422); assert.strictEqual((await t.client()('GET', '/api/feedback/roadmap')).body.done[0].id, id);
    const c1 = (await b('POST', `/api/feedback/${id}/comments`, { body: 'me too' })).body.id; await a('POST', `/api/feedback/${id}/comments`, { body: 'reply', parent_id: c1 });
    await ed('PATCH', `/api/feedback/comments/${c1}`, { hidden: true }); const pub = (await t.client()('GET', `/api/feedback/${id}`)).body.comments; assert.deepStrictEqual(pub.map(x => x.body), ['reply']);
    assert.strictEqual((await t.client()('POST', '/api/feedback', { kind: 'bug', title: 'anon', body: 'x' })).status, 401);
  } finally { t.close(); }
});
test('tools catalogue: seeded, FTS search, paid tools rejected unless flag, health records', async () => {
  const t = await boot(); try {
    const ed = await t.mkUser('e@test.local', 'editor'), g = t.client(); assert.ok((await g('GET', '/api/tools')).body.length >= 10); assert.ok((await g('GET', '/api/tools?q=speech')).body.some(x => x.name === 'whisper.cpp'));
    const tool = { name: 'PaidThing', desc_en: 'x', desc_th: 'x', category: 'LLM', free_limits: 'none', url: 'https://example.com', requires_payment: true };
    assert.strictEqual((await ed('POST', '/api/tools', tool)).status, 422); assert.strictEqual((await ed('POST', '/api/tools', { ...tool, requires_payment: false, url: 'http://insecure' })).status, 400);
    const ok = await ed('POST', '/api/tools', { ...tool, name: 'Local', requires_payment: false, health_url: t.base + '/api/config' }); assert.strictEqual(ok.status, 201);
    assert.strictEqual((await ed('POST', `/api/tools/${ok.body.id}/check`)).body.ok, true); const h = (await g('GET', `/api/tools/${ok.body.id}/health`)).body; assert.strictEqual(h.length, 1); assert.strictEqual(h[0].status_code, 200);
  } finally { t.close(); }
});
test('PromptPay endpoint builds a verified payload from a payment destination', async () => {
  const t = await boot(); try { require('../server/lib/payments').create(t.app.db, { kind: 'promptpay', account_id: '0812345678' }); const r = (await t.client()('GET', '/api/donate/info?amount=100')).body, pp = r.methods.find(m => m.kind === 'promptpay'); assert.ok(require('../server/lib/promptpay').verify(pp.payload)); assert.deepStrictEqual(r.quick, [20, 50, 100, 300, 500]); } finally { t.close(); }
});
test('FFmpeg arg builder: validates input, no shell metacharacter injection, scene parse', () => {
  const db = open(':memory:'); migrate(db); seed(db); const S = new Settings(db);
  assert.throws(() => J.buildArgs('trim', { start: 10, end: 5 }, 'i', 'o', S)); assert.throws(() => J.buildArgs('trim', { start: '1;rm -rf /', end: 5 }, 'i', 'o', S)); assert.throws(() => J.buildArgs('export', { format: 'avi' }, 'i', 'o', S)); assert.throws(() => J.buildArgs('rm', {}, 'i', 'o', S));
  assert.ok(J.buildArgs('export', { format: 'webm' }, 'i', 'o', S).args.includes('libvpx-vp9')); assert.strictEqual(J.parseTime('01:02:03.5'), 3723.5); assert.ok(J.buildArgs('split', { segment_seconds: 30 }, 'i', 'o', S).args.includes('segment'));
  const sub = J.buildArgs('subtitles', {}, 'i', 'o', S, "/d/a'b:c.srt").args.join(' '); assert.ok(sub.includes("a\\'b\\:c.srt")); assert.deepStrictEqual(J.parseScenes('x pts_time:1.5 y\n pts_time:9.25'), [1.5, 9.25]);
  assert.throws(() => J.buildArgs('scene', { threshold: 5 }, 'i', 'o', S));
});
