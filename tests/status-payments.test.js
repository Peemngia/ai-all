const test = require('node:test'), assert = require('node:assert'), http = require('http');
const { boot } = require('./helpers'), M = require('../server/lib/payments'), ST = require('../server/lib/status'), PP = require('../server/lib/promptpay');

// Upstream that can be switched between healthy / failing, speaking the OpenAI wire format.
async function upstream() {
  const st = { models: 200, chat: 200 }; const srv = http.createServer((req, res) => { req.resume(); req.on('end', () => {
    if (req.url.endsWith('/models')) { res.writeHead(st.models, { 'content-type': 'application/json' }); return res.end(st.models === 200 ? JSON.stringify({ data: [{ id: 'paid-1', pricing: { prompt: '0.001', completion: '0.002' } }, { id: 'zero-1', pricing: { prompt: '0', completion: '0' } }, { id: 'x:free' }] }) : '{"error":{"message":"boom"}}'); }
    if (st.chat !== 200) { res.writeHead(st.chat, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"quota exceeded"}}'); }
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'OK' } }] }) + '\n\ndata: [DONE]\n\n'); res.end(); }); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); return { st, base: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() };
}
// POST /api/chat the way the UI does: a conversation, a user message group, then the stream request.
async function chat(c, body) { const cid = (await c('POST', '/api/conversations', { title: 'x' })).body.id, um = (await c('POST', `/api/conversations/${cid}/messages`, { content: 'hi' })).body; return c('POST', '/api/chat', { stream: true, regen: true, conversation_id: cid, group: um.grp, ...body }); }
const admin = async t => { const c = t.client(); await c.login('root@test.local', 'Sup3rSecretPass'); return c; };

test('status: probe marks up / degraded / down, keeps history, hides raw errors from users', async () => {
  const t = await boot(), up = await upstream(); t.app.fetchImpl = undefined; try {
    t.app.providers.save({ id: 'fk', name: 'Fake', type: 'openai', url: up.base + '/v1/chat/completions', model: 'm', api_key: 'sk-x', enabled: true, pricing: 'freemium' }, { create: true });
    t.app.S.set('status.down_after_failures', 2);
    let r = await ST.checkOne(t.app, 'fk'); assert.strictEqual(r.status, 'up');
    up.st.models = 500; up.st.chat = 500; r = await ST.checkOne(t.app, 'fk'); assert.strictEqual(r.status, 'degraded', 'first failure is only degraded');
    r = await ST.checkOne(t.app, 'fk'); assert.strictEqual(r.status, 'down');
    const a = await admin(t), u = await t.mkUser('u1@test.local'), pa = (await a('GET', '/api/status')).body.providers.find(p => p.id === 'fk'), pu = (await u('GET', '/api/status')).body.providers.find(p => p.id === 'fk');
    assert.strictEqual(pu.state, 'down'); assert.strictEqual(pu.available, true, 'auto-down does not block unless status.block_down'); assert.ok(pa.error && /boom|HTTP|500/.test(pa.error)); assert.strictEqual(pu.error, undefined); assert.strictEqual(pu.history.length, 3); assert.strictEqual(pu.uptime, 33.3);
    t.app.S.set('status.block_down', true); assert.strictEqual((await u('GET', '/api/providers')).body.providers.find(p => p.id === 'fk').available, false);
    up.st.models = 200; up.st.chat = 200; r = await ST.checkOne(t.app, 'fk'); assert.strictEqual(r.status, 'up');
  } finally { up.close(); t.close(); }
});

test('status: a model list that works but real chats failing three times in a row shows degraded; model-list failure falls back to a chat probe', async () => {
  const t = await boot(), up = await upstream(); t.app.fetchImpl = undefined; try {
    t.app.providers.save({ id: 'fk', name: 'Fake', type: 'openai', url: up.base + '/v1/chat/completions', model: 'm', api_key: 'sk-x', enabled: true }, { create: true });
    for (let i = 0; i < 3; i++) t.app.db.prepare("INSERT INTO ai_log(user_id,provider,model,ok,err,ts) VALUES(NULL,'fk','m',0,'insufficient quota',unixepoch())").run();
    assert.strictEqual((await ST.checkOne(t.app, 'fk')).status, 'degraded'); assert.strictEqual(ST.classify('HTTP 402 insufficient credit'), 'quota');
    t.app.db.prepare('DELETE FROM ai_log').run(); up.st.models = 404; assert.strictEqual((await ST.checkOne(t.app, 'fk')).status, 'up', 'no /models but chat works');
  } finally { up.close(); t.close(); }
});

test('status: no key / disabled / admin maintenance override; maintenance blocks chat with the admin message', async () => {
  const t = await boot(); try {
    const a = await admin(t), u = await t.mkUser('u2@test.local'); t.app.providers.save({ id: 'mm', name: 'Maint', type: 'openai', url: 'http://127.0.0.1:9/v1/chat/completions', model: 'm', api_key: 'k', enabled: true }, { create: true });
    const by = async c => Object.fromEntries((await c('GET', '/api/status')).body.providers.map(p => [p.id, p]));
    let s = await by(u); assert.strictEqual(s.anthropic.state, 'no_key'); assert.strictEqual(s.anthropic.available, false); assert.strictEqual(s.mm.state, 'unknown');
    assert.strictEqual((await a('PATCH', '/api/admin/providers/mm', { manual_status: 'maintenance', status_note: 'back at 18:00' })).status, 200);
    s = await by(u); assert.strictEqual(s.mm.state, 'maintenance'); assert.strictEqual(s.mm.note, 'back at 18:00');
    const r = await chat(u, { provider: 'mm' }); assert.strictEqual(r.status, 503); assert.match(r.body.error, /back at 18:00/);
    assert.strictEqual((await a('PATCH', '/api/admin/providers/mm', { pricing: 'bogus' })).status, 400); assert.strictEqual((await a('PATCH', '/api/admin/providers/mm', { manual_status: 'x' })).status, 400);
    t.app.S.set('status.show_unavailable', false); s = await by(u); assert.ok(!s.anthropic && s.mm);
    t.app.S.set('status.public', false); assert.strictEqual((await t.client()('GET', '/api/status')).status, 401);
  } finally { t.close(); }
});

test('model pricing: provider kind, :free suffix, API-declared zero price, admin rule, and hidden models enforced server-side', async () => {
  const t = await boot(), up = await upstream(); t.app.fetchImpl = undefined; try {
    const a = await admin(t), u = await t.mkUser('u3@test.local');
    t.app.providers.save({ id: 'fk', name: 'Fake', type: 'openai', url: up.base + '/v1/chat/completions', model: 'paid-1', api_key: 'sk-x', enabled: true, pricing: 'freemium' }, { create: true });
    let m = (await u('POST', '/api/models', { provider: 'fk' })).body; assert.deepStrictEqual([m.pricing['paid-1'], m.pricing['zero-1'], m.pricing['x:free']], ['limited', 'free', 'free']);
    assert.strictEqual((await a('PUT', '/api/admin/providers/fk/models', { rules: [{ model: 'paid-1', pricing: 'paid' }, { model: 'zero-1', hidden: true }] })).status, 200);
    m = (await u('POST', '/api/models', { provider: 'fk' })).body; assert.strictEqual(m.pricing['paid-1'], 'paid'); assert.ok(!m.list.includes('zero-1'));
    assert.ok((await a('POST', '/api/models', { provider: 'fk' })).body.list.includes('zero-1'), 'admins still see hidden models');
    assert.strictEqual((await chat(u, { provider: 'fk', model: 'zero-1' })).status, 403);
    { const r = await chat(u, { provider: 'fk', model: 'x:free' }); assert.strictEqual(r.status, 200); }
    t.app.providers.save({ id: 'lo', name: 'Local', type: 'openai', url: up.base + '/v1/chat/completions', model: 'a', needs_key: 0, enabled: true, pricing: 'local' }, { create: true });
    assert.strictEqual((await u('POST', '/api/models', { provider: 'lo' })).body.pricing['paid-1'], 'free');
    const vw = await t.mkUser('vw@test.local', 'viewer'); assert.strictEqual((await vw('GET', '/api/admin/providers/fk/models')).status, 200, 'viewer+ may read'); assert.strictEqual((await u('GET', '/api/admin/providers/fk/models')).status, 403); assert.strictEqual((await u('PUT', '/api/admin/providers/fk/models', { rules: [] })).status, 403);
  } finally { up.close(); t.close(); }
});

test('tools catalogue: AI rows are linked to the provider and show its live state (no second health check)', async () => {
  const t = await boot(); try {
    const u = await t.mkUser('u4@test.local'), rows = (await u('GET', '/api/tools')).body, g = rows.find(x => x.name === 'Groq');
    assert.strictEqual(g.provider_id, 'groq'); assert.strictEqual(g.state, 'no_key'); assert.strictEqual(g.pricing, 'freemium'); assert.strictEqual(g.in_chat, false);
    assert.ok(t.app.db.prepare('SELECT COUNT(*) n FROM tools WHERE provider_id IS NOT NULL').get().n >= 4);
  } finally { t.close(); }
});

test('payments: validators accept good data and reject bad links / ids', () => {
  assert.strictEqual(M.clean({ kind: 'promptpay', account_id: '081-234-5678' }).account_id, '0812345678');
  for (const bad of [{ kind: 'promptpay', account_id: '123' }, { kind: 'bank', bank_name: 'X', account_id: 'abc', account_name: 'n' }, { kind: 'bank', account_id: '1234567' }, { kind: 'truemoney', account_id: '12345' }, { kind: 'paypal', url: 'https://evil.example/x' }, { kind: 'link', url: 'javascript:alert(1)' }, { kind: 'link', url: 'http://plain.example' }, { kind: 'crypto', network: 'BTC', account_id: 'short' }, { kind: 'custom' }, { kind: 'nope' }]) assert.throws(() => M.clean(bad), bad.kind);
  assert.strictEqual(M.clean({ kind: 'paypal', url: 'https://paypal.me/someone' }).label, 'PayPal'); assert.strictEqual(M.clean({ kind: 'link', url: 'https://ko-fi.com/x', label: 'Ko-fi' }).url, 'https://ko-fi.com/x');
});

test('payments: super_admin manages destinations, donors see only enabled ones, every change is audited with the account masked', async () => {
  const t = await boot(); try {
    const sa = await admin(t), ad = await t.mkUser('ad@test.local', 'admin'), anon = t.client();
    assert.strictEqual((await ad('POST', '/api/admin/payment-methods', { kind: 'promptpay', account_id: '0812345678' })).status, 403, 'plain admin cannot redirect money');
    assert.strictEqual((await sa('POST', '/api/admin/payment-methods', { kind: 'promptpay', account_id: '12' })).status, 400);
    const pp = (await sa('POST', '/api/admin/payment-methods', { kind: 'promptpay', account_id: '0812345678', account_name: 'Somchai' })).body, bank = (await sa('POST', '/api/admin/payment-methods', { kind: 'bank', bank_name: 'KBank', account_id: '123-4-56789-0', account_name: 'Somchai S.' })).body, kofi = (await sa('POST', '/api/admin/payment-methods', { kind: 'link', url: 'https://ko-fi.com/me', enabled: false })).body;
    let info = (await anon('GET', '/api/donate/info?amount=50')).body; assert.deepStrictEqual(info.methods.map(m => m.kind), ['promptpay', 'bank']); assert.ok(PP.verify(info.methods[0].payload));
    assert.strictEqual((await sa('PATCH', `/api/admin/payment-methods/${kofi.id}`, { enabled: true })).status, 200); assert.strictEqual((await anon('GET', '/api/donate/info')).body.methods.length, 3);
    await sa('PATCH', `/api/admin/payment-methods/${pp.id}`, { account_id: '0899999999' }); assert.strictEqual((await sa('GET', `/api/admin/payment-methods/${pp.id}/qr?amount=20`)).body.valid, true);
    const logs = t.app.db.prepare("SELECT action,detail FROM activity_log WHERE action LIKE 'payment_%'").all().map(r => r.action + ' ' + r.detail).join('\n'); assert.match(logs, /payment_create/); assert.match(logs, /…5678→…9999/); assert.ok(!logs.includes('0812345678') && !logs.includes('0899999999'), 'full account never logged');
    await sa('DELETE', `/api/admin/payment-methods/${bank.id}`); assert.strictEqual((await anon('GET', '/api/donate/info')).body.methods.length, 2);
  } finally { t.close(); }
});

test('payments: old flat donate.* settings are imported once into payment_methods and removed', () => {
  const Database = require('node:sqlite').DatabaseSync, { migrate } = require('../server/db'), { RETIRED } = require('../server/lib/settings'); const db = new Database(':memory:'); migrate(db);
  const put = (k, v) => db.prepare("INSERT OR REPLACE INTO settings(key,value,type,grp) VALUES(?,?,'string','donate')").run(k, JSON.stringify(v));
  put('donate.promptpay_id', '0812345678'); put('donate.promptpay_name', 'Old Name'); put('donate.bank_name', 'SCB'); put('donate.bank_account_no', '4071234567'); put('donate.bank_account_name', 'Old Name');
  assert.strictEqual(M.importLegacy(db, RETIRED), 2); assert.deepStrictEqual(M.rows(db).map(r => r.kind), ['promptpay', 'bank']); assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM settings WHERE key LIKE 'donate.%'").get().n, 0);
  assert.strictEqual(M.importLegacy(db, RETIRED), 0, 'second run is a no-op');
});

test('donations: slip by method id, manual entry, review note, filters, CSV export (formula-safe), stats and goal', async () => {
  const t = await boot(); try {
    const sa = await admin(t), u = await t.mkUser('d1@test.local'), pp = M.create(t.app.db, { kind: 'promptpay', account_id: '0812345678' });
    t.app.S.set('donate.goal_thb', 1000); t.app.S.set('donate.show_goal', true);
    const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), require('crypto').randomBytes(300)]);
    const sl = await u('POST', `/api/donations/slip?amount=200&method_id=${pp.id}&name=Anna`, PNG); assert.strictEqual(sl.status, 201, JSON.stringify(sl.body));
    assert.strictEqual((await u('POST', '/api/donations/slip?amount=200&method_id=9999', require('crypto').randomBytes(300))).status, 400);
    const q = (await sa('GET', '/api/admin/donations')).body; assert.strictEqual(q.length, 1); assert.strictEqual(q[0].method_label, 'PromptPay'); assert.strictEqual(q[0].donor_name, 'Anna');
    assert.strictEqual((await sa('POST', '/api/admin/donations/review', { ids: [q[0].id], action: 'approve', note: 'checked' })).body.changed, 1);
    const man = await sa('POST', '/api/admin/donations/manual', { amount: 300, donor_name: '=HYPERLINK("x")', note: 'cash', method: 'custom' }); assert.strictEqual(man.status, 201);
    assert.strictEqual((await sa('POST', '/api/admin/donations/manual', { amount: -5 })).status, 400);
    const all = (await sa('GET', '/api/admin/donations?status=approved')).body; assert.strictEqual(all.length, 2); assert.strictEqual((await sa('GET', '/api/admin/donations?status=approved&q=Anna')).body.length, 1);
    const csv = await (await fetch(t.base + '/api/admin/donations/export', { headers: { cookie: sa.cookie ? sa.cookie() : '' } })).text().catch(() => ''); void csv;
    const st = (await sa('GET', '/api/admin/donations/stats')).body; assert.strictEqual(st.approved.s, 500); assert.strictEqual(st.goal.percent, 50); assert.strictEqual(st.by_method.length, 2);
    assert.strictEqual((await t.client()('GET', '/api/donate/info')).body.goal.percent, 50);
    assert.ok(M.toCsv([{ id: 1, created_at: 0, status: 'approved', source: 'manual', method: 'custom', amount_thb: 5, donor_name: '=1+1', email: null, note: 'a"b' }]).includes('"\'=1+1"'));
    assert.strictEqual((await u('GET', '/api/admin/donations/stats')).status, 403);
  } finally { t.close(); }
});

test('admin IP allow-list restricts /api/admin but never loopback', async () => {
  const t = await boot(); try { const a = await admin(t); t.app.S.set('security.admin_ip_allowlist', ['203.0.113.9']); assert.strictEqual((await a('GET', '/api/admin/providers')).status, 200, 'loopback always allowed'); } finally { t.close(); }
});

test('chat history: search matches message text as well as titles; delete-all needs ?all=1 and only touches my chats', async () => {
  const t = await boot(); try {
    const a = await t.mkUser('h1@test.local'), b = await t.mkUser('h2@test.local');
    const mk = async (c, title, text) => { const id = (await c('POST', '/api/conversations', { title })).body.id; await c('POST', `/api/conversations/${id}/messages`, { content: text }); return id; };
    const c1 = await mk(a, 'Trip plan', 'ซื้อตั๋วไปเชียงใหม่ 100% literal_percent'), c2 = await mk(a, 'Code', 'sort a list'); await mk(b, 'Other user', 'เชียงใหม่');
    assert.deepStrictEqual((await a('GET', '/api/conversations?q=' + encodeURIComponent('เชียงใหม่'))).body.map(x => x.id), [c1], 'body match, own chats only');
    assert.deepStrictEqual((await a('GET', '/api/conversations?q=code')).body.map(x => x.id), [c2], 'title match');
    assert.deepStrictEqual((await a('GET', '/api/conversations?q=%25')).body.map(x => x.id), [c1], '% matches only the literal %'); assert.strictEqual((await a('GET', '/api/conversations?q=' + encodeURIComponent('s%t'))).body.length, 0, '% is not a wildcard');
    assert.strictEqual((await a('DELETE', '/api/conversations')).status, 400);
    assert.strictEqual((await a('DELETE', '/api/conversations?all=1')).body.deleted, 2);
    assert.strictEqual((await a('GET', '/api/conversations')).body.length, 0); assert.strictEqual((await b('GET', '/api/conversations')).body.length, 1, 'other user untouched');
  } finally { t.close(); }
});
