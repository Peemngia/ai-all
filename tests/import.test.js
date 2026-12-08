const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { boot } = require('./helpers'), P = require('../server/lib/providers'), { importHub } = require('../scripts/import-aihub');

test('import from an old AI Hub folder: users keep their passwords, keys are re-encrypted, chats/invites/shares/logs/settings arrive', async () => {
  const t = await boot(); try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-')), salt = 'deadbeefcafebabe', hash = crypto.scryptSync('oldSecret1', salt, 32).toString('hex');
    fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({
      users: [{ id: 'u1', name: 'Somchai Y', hash: `${salt}:${hash}`, role: 'user', banned: false, created: 1700000000000, quota: 7 }, { id: 'u2', name: 'boss', hash: 'garbage', role: 'admin', banned: true, created: 1700000000000 }],
      providers: [{ id: 'groq', name: 'Groq X', type: 'openai', url: 'https://api.groq.com/openai/v1/chat/completions', model: 'm1', on: true, adm: true, key: 'gsk-FAKE-KEY-1234' }, { id: 'mine', name: 'Mine', type: 'openai', url: 'http://localhost:1234/v1', model: 'q', on: true, adm: false, key: '' }, { id: 'bad id!', name: 'x', type: 'openai', url: '', model: '', key: '' }],
      chats: { u1: [{ id: 1700000000001, title: 'old chat', pin: true, msgs: [{ role: 'user', content: 'hi', g: 5 }, { role: 'assistant', content: 'yo', pid: 'groq', model: 'm1', g: 5 }] }], ghost: [{ title: 'orphan', msgs: [] }] },
      invites: [{ code: 'abc123', note: 'n', max: 3, uses: 1, exp: 4102444800000, t: 1700000000000 }],
      shares: { aaaaaaaaaaaa: { t: 1700000000000, uid: 'u1', title: 'S', m: [{ r: 'u', c: 'q' }, { r: 'a', c: 'a', p: 'Groq' }] } },
      settings: { reg: 'invite', quota: 12, notice: 'hello', upl: false, rpm: 9, keepLogs: false, days: 14, pub: 'https://x.example' }, fcfg: { maxMB: 5, allow: 'png, .PDF', block: 'exe' }, files: [{ id: 'f' }] }));
    fs.writeFileSync(path.join(dir, 'logs.jsonl'), JSON.stringify({ id: 'l1', t: 1700000000000, uid: 'u1', user: 'Somchai Y', ai: 'groq', model: 'm1', ok: 1, ms: 12, ch: 2, prompt: 'hi', reply: 'yo', att: [{ n: 'a.png' }] }) + '\n\nnot json\n');
    const rep = importHub(t.app, dir, { domain: 'hub.test' }); assert.deepStrictEqual([rep.users, rep.providers, rep.chats, rep.messages, rep.invites, rep.shares, rep.logs], [2, 2, 1, 2, 1, 1, 1]);
    assert.ok(rep.skipped.some(x => /bad id/.test(x)) && rep.skipped.some(x => /orphan|ghost/.test(x)) && rep.skipped.some(x => /files in the old storage/.test(x)));
    const raw = t.app.db.prepare("SELECT api_key FROM ai_providers WHERE id='groq'").get().api_key; assert.ok(raw && !raw.includes('gsk-') && P.unseal(t.app.key, raw, 'groq') === 'gsk-FAKE-KEY-1234');
    const g = t.app.providers.forAdmin(t.app.providers.row('groq')); assert.ok(g.admin_only && g.enabled && g.usable && g.name === 'Groq X');
    const c = t.client(); assert.strictEqual((await c.login('somchai_y@hub.test', 'wrong')).status, 401); assert.strictEqual((await c.login('somchai_y@hub.test', 'oldSecret1')).status, 200);
    assert.ok(t.app.db.prepare("SELECT pass_hash FROM users WHERE email='somchai_y@hub.test'").get().pass_hash.startsWith('scrypt$'), 'upgraded on login'); assert.strictEqual((await c('GET', '/api/auth/me')).body.quota.limit, 7);
    const list = (await c('GET', '/api/conversations')).body; assert.ok(list[0].pinned && list[0].title === 'old chat'); const msgs = (await c('GET', `/api/conversations/${list[0].id}`)).body.messages; assert.deepStrictEqual(msgs.map(m => [m.provider, m.grp]), [[null, '5'], ['groq', '5']]);
    assert.strictEqual((await t.client()('POST', '/api/auth/login', { email: 'boss@hub.test', password: 'x' })).status, 401);
    assert.strictEqual(t.app.db.prepare("SELECT role,banned FROM users WHERE email='boss@hub.test'").get().banned, 1);
    const S = t.app.S; assert.deepStrictEqual([S.get('app.registration_mode'), S.get('ai.daily_quota'), S.get('app.notice'), S.get('ai.allow_attachments'), S.get('rate.chat_per_min'), S.get('ai.keep_logs'), S.get('ai.retention_days'), S.get('upload.max_bytes')], ['invite', 12, 'hello', false, 9, false, 14, 5 * 1048576]); assert.deepStrictEqual(S.get('upload.allowed_ext'), ['png', 'pdf']);
    assert.ok(t.app.db.prepare("SELECT code FROM invites WHERE code='abc123'").get()); assert.ok(t.app.db.prepare("SELECT 1 FROM shares WHERE id='aaaaaaaaaaaa'").get());
    assert.strictEqual((await fetch(t.base + '/s/aaaaaaaaaaaa')).status, 200); assert.strictEqual(JSON.parse(t.app.db.prepare("SELECT attachments FROM ai_log WHERE id='l1'").get().attachments)[0].name, 'a.png');
    const sup = t.client(); await sup.login('root@test.local', 'Sup3rSecretPass'); assert.strictEqual((await sup('GET', '/api/admin/ai-log?q=hi')).body.total, 1);
  } finally { t.close(); }
});
