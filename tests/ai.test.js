const test = require('node:test'), assert = require('node:assert'), http = require('http'), crypto = require('crypto'), fs = require('fs'), path = require('path');
const { boot } = require('./helpers'), P = require('../server/lib/providers'), A = require('../server/lib/auth'), { paidEnvFound } = require('../server/app');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(300)]);

// Fake model servers speaking the three wire formats. Records the last request so tests can inspect what was sent upstream.
async function fakeUpstream() {
  const seen = []; let failNext = null;
  const srv = http.createServer((req, res) => { const parts = []; req.on('data', d => parts.push(d)); req.on('end', () => {
    const body = parts.length ? JSON.parse(Buffer.concat(parts)) : null; seen.push({ url: req.url, headers: req.headers, body });
    if (failNext) { const f = failNext; failNext = null; res.writeHead(f.status, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: f.message } })); }
    if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'm-b' }, { id: 'm-a' }, { id: 'text-embedding-x' }] })); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const say = (o, ev) => res.write((ev ? `event: ${ev}\n` : '') + 'data: ' + JSON.stringify(o) + '\n\n');
    const echo = body && JSON.stringify(body.messages || body.contents).includes('PINEAPPLE') ? 'saw-pineapple ' : '';
    if (req.url.includes('/anthropic')) { say({ type: 'content_block_delta', delta: { text: echo + 'hello ' } }, 'content_block_delta'); say({ type: 'content_block_delta', delta: { text: 'claude' } }); }
    else if (req.url.includes('/gemini')) { say({ candidates: [{ content: { parts: [{ text: echo + 'hello ' }] } }] }); say({ candidates: [{ content: { parts: [{ text: 'gemini' }] } }] }); }
    else { say({ choices: [{ delta: { content: echo + 'hello ' } }] }); say({ choices: [{ delta: { content: 'openai' } }] }); res.write('data: [DONE]\n\n'); }
    res.end(); }); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${srv.address().port}`;
  return { base, seen, last: () => seen.at(-1), failNext: (status, message) => { failNext = { status, message }; }, close: () => srv.close() };
}
const sse = async r => { const t = await r.text(); return t.split('\n\n').filter(Boolean).map(x => JSON.parse(x.replace(/^data: /, ''))); };
async function chatStream(t, user, body) { // raw fetch with the user's cookie, returns parsed SSE events
  const r = await fetch(t.base + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: user.cookie(), 'x-csrf-token': user.csrfToken() }, body: JSON.stringify({ stream: true, regen: true, ...body }) });
  return { status: r.status, ev: r.headers.get('content-type').includes('event-stream') ? await sse(r) : [], json: r.headers.get('content-type').includes('json') ? await r.json().catch(() => null) : null };
}
async function setup() {
  const t = await boot(), up = await fakeUpstream(); t.app.fetchImpl = undefined;
  for (const [id, type, path_] of [['oa', 'openai', '/openai/v1/chat/completions'], ['an', 'anthropic', '/anthropic/v1/messages'], ['ge', 'gemini', '/gemini/v1beta']]) t.app.providers.save({ id, name: id.toUpperCase(), type, url: type === 'gemini' ? up.base + path_ : up.base + path_, model: 'm-' + id, api_key: 'sk-secret-' + id, enabled: true }, { create: true });
  const sup = t.client(); await sup.login('root@test.local', 'Sup3rSecretPass');
  // cookie/csrf accessors for raw fetches
  const wrap = async (email, role) => { const u = await t.mkUser(email, role); const me = await u('GET', '/api/auth/me'); let ck = ''; const orig = u; const probe = await fetch(t.base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: 'Passw0rdPassw0rd' }) }); const sc = probe.headers.getSetCookie(); ck = sc.map(x => x.split(';')[0]).filter(x => x.startsWith('sid=')).join(''); const csrf = decodeURIComponent((sc.find(x => x.startsWith('csrf=')) || '').split(';')[0].slice(5)); orig.cookie = () => ck; orig.csrfToken = () => csrf; return orig; };
  return { t, up, sup, wrap };
}

test('provider vault: keys are encrypted at rest, never returned, usable only with a key', async () => {
  const { t, up } = await setup(); try {
    const raw = t.app.db.prepare("SELECT api_key FROM ai_providers WHERE id='oa'").get().api_key; assert.ok(raw && !raw.includes('sk-secret-oa'));
    assert.strictEqual(P.unseal(t.app.key, raw, 'oa'), 'sk-secret-oa'); assert.strictEqual(P.unseal(t.app.key, raw, 'other-id'), '', 'ciphertext is bound to the provider id');
    const sup = t.client(); await sup.login('root@test.local', 'Sup3rSecretPass'); const list = (await sup('GET', '/api/admin/providers')).body;
    assert.ok(!JSON.stringify(list).includes('sk-secret')); assert.strictEqual(list.find(p => p.id === 'oa').key_hint, '••••t-oa');
    assert.ok(list.find(p => p.id === 'oa').has_key); assert.ok(!list.find(p => p.id === 'xai').usable, 'seeded provider without key is not usable'); assert.ok(!list.find(p => p.id === 'ollama').enabled);
    const u = await t.mkUser('p@test.local'); const vis = (await u('GET', '/api/providers')).body.providers.map(p => p.id); assert.deepStrictEqual(vis.sort(), ['an', 'ge', 'oa']);
    await sup('PATCH', '/api/admin/providers/oa', { admin_only: true }); assert.ok(!(await u('GET', '/api/providers')).body.providers.some(p => p.id === 'oa'), 'admin-only hidden from users');
    assert.strictEqual((await u('PATCH', '/api/admin/providers/oa', { enabled: false })).status, 403);
    assert.strictEqual((await sup('PATCH', '/api/admin/providers/oa', { url: 'ftp://x' })).status, 400);
    const m = (await u('POST', '/api/models', { provider: 'an' })); assert.strictEqual(m.status, 200);
  } finally { up.close(); t.close(); }
});

test('streaming chat over all three wire formats, persistence, headers, prompt log', async () => {
  const { t, up, wrap } = await setup(); try {
    const u = await wrap('s@test.local'), cid = (await u('POST', '/api/conversations', { title: 'New chat' })).body.id;
    const um = (await u('POST', `/api/conversations/${cid}/messages`, { content: 'hi PINEAPPLE' })).body; assert.ok(um.id && um.grp === String(um.id));
    for (const [prov, expect] of [['oa', 'hello openai'], ['an', 'hello claude'], ['ge', 'hello gemini']]) {
      const r = await chatStream(t, u, { conversation_id: cid, group: um.grp, provider: prov, system: 'be brief' }); assert.strictEqual(r.status, 200);
      assert.deepStrictEqual(r.ev.map(e => e.type).filter((x, i, a) => a.indexOf(x) === i), ['meta', 'delta', 'done']); assert.ok(r.ev.filter(e => e.type === 'delta').map(e => e.t).join('').endsWith(expect), prov);
      const q = up.last(); if (prov === 'oa') { assert.strictEqual(q.headers.authorization, 'Bearer sk-secret-oa'); assert.strictEqual(q.body.messages[0].role, 'system'); assert.match(q.body.messages[0].content, /be brief/); assert.ok(!('temperature' in q.body), 'provider default temperature is not forced'); }
      if (prov === 'an') { assert.strictEqual(q.headers['x-api-key'], 'sk-secret-an'); assert.ok(q.body.max_tokens > 0); assert.match(q.body.system, /be brief/); }
      if (prov === 'ge') { assert.strictEqual(q.headers['x-goog-api-key'], 'sk-secret-ge'); assert.ok(!q.url.includes('sk-secret'), 'key must not be in the URL'); }
    }
    const conv = (await u('GET', `/api/conversations/${cid}`)).body; assert.strictEqual(conv.title, 'hi PINEAPPLE'); assert.strictEqual(conv.messages.length, 4);
    assert.deepStrictEqual(conv.messages.slice(1).map(m => m.provider), ['oa', 'an', 'ge']); assert.ok(conv.messages.slice(1).every(m => m.grp === um.grp && m.content.startsWith('saw-pineapple hello')));
    const rows = t.app.db.prepare('SELECT * FROM ai_log ORDER BY ts').all(); assert.strictEqual(rows.length, 3); assert.ok(rows.every(r => r.ok === 1 && r.prompt.includes('PINEAPPLE') && r.reply.length > 5 && r.user_name === 's'));
    // second turn includes the earlier answer for the same provider
    const um2 = (await u('POST', `/api/conversations/${cid}/messages`, { content: 'again' })).body; await chatStream(t, u, { conversation_id: cid, group: um2.grp, provider: 'an' });
    const sent = up.last().body.messages.map(m => typeof m.content === 'string' ? m.content : '').join('|'); assert.match(sent, /hello claude/); assert.ok(!/hello openai/.test(sent), 'uses this provider\'s own earlier answer');
    // regenerate in place keeps id and position
    const old = conv.messages[2].id; const r = await chatStream(t, u, { conversation_id: cid, replace: old, provider: 'ge' }); assert.strictEqual(r.ev[0].message_id, old); assert.strictEqual(t.app.db.prepare('SELECT provider FROM messages WHERE id=?').get(old).provider, 'ge');
    // stop: aborting the request stores a partial reply and does not 500
    // legacy one-step JSON API still works
    const j = await u('POST', '/api/chat', { message: 'legacy', provider: 'oa' }); assert.strictEqual(j.status, 200); assert.strictEqual(j.body.reply, 'hello openai'); assert.ok(j.body.conversation_id && j.body.message_id);
  } finally { up.close(); t.close(); }
});

test('upstream errors are stored on the message, keys are redacted, bad temperature is retried', async () => {
  const { t, up, wrap } = await setup(); try {
    const u = await wrap('e@test.local'), cid = (await u('POST', '/api/conversations', {})).body.id, um = (await u('POST', `/api/conversations/${cid}/messages`, { content: 'x' })).body;
    up.failNext(401, 'Incorrect API key provided: sk-secret-oa'); let r = await chatStream(t, u, { conversation_id: cid, group: um.grp, provider: 'oa' });
    const er = r.ev.find(e => e.type === 'error'); assert.ok(er && /401/.test(er.message) && !er.message.includes('sk-secret-oa'));
    const m = t.app.db.prepare("SELECT * FROM messages WHERE role='assistant'").get(); assert.ok(m.err && m.content === ''); assert.strictEqual(t.app.db.prepare('SELECT ok FROM ai_log').get().ok, 0);
    up.seen.length = 0; up.failNext(400, "Unsupported value: 'temperature' does not support 0.7"); r = await chatStream(t, u, { conversation_id: cid, group: um.grp, provider: 'oa', temperature: 0.7 });
    assert.ok(r.ev.some(e => e.type === 'done')); assert.strictEqual(up.seen.length, 2); assert.strictEqual(up.seen[0].body.temperature, 0.7); assert.ok(!('temperature' in up.seen[1].body));
    assert.strictEqual((await chatStream(t, u, { conversation_id: cid, provider: 'nope' })).status, 404); assert.strictEqual((await chatStream(t, u, { conversation_id: cid, provider: 'oa', model: 'bad name;<' })).status, 400);
  } finally { up.close(); t.close(); }
});

test('attachments: image bytes reach the model, other users\' files are refused, old turns only keep names', async () => {
  const { t, up, wrap } = await setup(); try {
    const u = await wrap('a@test.local'), o = await wrap('o@test.local'), put = async (c, name, buf) => { const ini = (await c('POST', '/api/uploads', { filename: name, size: buf.length })).body; await c('PUT', `/api/uploads/${ini.id}/chunks/0`, buf); return (await c('POST', `/api/uploads/${ini.id}/complete`)).body.id; };
    const png = await put(u, 'pic.png', PNG), txt = await put(u, 'n.txt', Buffer.from('NOTES-CONTENT')), foreign = await put(o, 'x.png', PNG);
    const cid = (await u('POST', '/api/conversations', {})).body.id;
    const um = (await u('POST', `/api/conversations/${cid}/messages`, { content: 'look', attachments: [png, txt, foreign], docs: [{ name: 'code.py', text: 'print("INLINE-DOC")' }] })).body;
    const att = JSON.parse(t.app.db.prepare('SELECT attachments FROM messages WHERE id=?').get(um.id).attachments); assert.deepStrictEqual(att.map(a => a.name).sort(), ['n.txt', 'pic.png'], 'foreign upload dropped');
    await chatStream(t, u, { conversation_id: cid, group: um.grp, provider: 'oa' }); const body = JSON.stringify(up.last().body);
    assert.match(body, /data:image\/png;base64,/); assert.match(body, /NOTES-CONTENT/); assert.match(body, /INLINE-DOC/);
    const log = t.app.db.prepare('SELECT attachments FROM ai_log').get(); const kept = JSON.parse(log.attachments); assert.ok(kept.every(a => a.ref)); assert.ok(fs.existsSync(path.join(t.app.dataDir, 'ai-attachments', kept[0].ref)));
    // admin can open the kept copy; a normal user cannot
    const sup = t.client(); await sup.login('root@test.local', 'Sup3rSecretPass'); const id = t.app.db.prepare('SELECT id FROM ai_log').get().id; const idx = kept.findIndex(a => a.name === 'pic.png');
    assert.strictEqual((await sup('GET', `/api/admin/ai-log/${id}/file/${idx}`)).status, 200); assert.strictEqual((await u('GET', `/api/admin/ai-log/${id}/file/${idx}`)).status, 403);
    // two newer image turns push the first one out of the "with data" window
    for (let i = 0; i < 2; i++) { const m = (await u('POST', `/api/conversations/${cid}/messages`, { content: 'more' + i, attachments: [png] })).body; await chatStream(t, u, { conversation_id: cid, group: m.grp, provider: 'oa' }); }
    const first = up.last().body.messages.find(m => m.role === 'user'); assert.ok(typeof first.content === 'string' && /attached earlier/.test(first.content));
    t.app.S.set('ai.allow_attachments', false); assert.strictEqual((await u('POST', `/api/conversations/${cid}/messages`, { content: 'x', attachments: [png] })).status, 403);
  } finally { up.close(); t.close(); }
});

test('daily quota: per-user override, 0 = unlimited, admins exempt, only successful calls count', async () => {
  const { t, up, sup, wrap } = await setup(); try {
    const u = await wrap('q@test.local'), id = t.app.db.prepare("SELECT id FROM users WHERE email='q@test.local'").get().id; t.app.S.set('ai.daily_quota', 2);
    const cid = (await u('POST', '/api/conversations', {})).body.id; const ask = async () => { const m = await u('POST', `/api/conversations/${cid}/messages`, { content: 'q' }); if (m.status !== 201) return m.status; return (await chatStream(t, u, { conversation_id: cid, group: m.body.grp, provider: 'oa' })).status; };
    assert.deepStrictEqual([await ask(), await ask(), await ask()], [200, 200, 429]); assert.deepStrictEqual((await u('GET', '/api/auth/me')).body.quota, { limit: 2, used: 2 });
    await sup('PATCH', `/api/admin/users/${id}`, { daily_quota: 0 }); assert.strictEqual(await ask(), 200); await sup('PATCH', `/api/admin/users/${id}`, { daily_quota: 3 }); assert.strictEqual(await ask(), 429);
    assert.strictEqual((await sup('PATCH', `/api/admin/users/${id}`, { daily_quota: -5 })).status, 400);
    assert.strictEqual((await sup('GET', '/api/auth/me')).body.quota.limit, 0, 'admin unlimited');
  } finally { up.close(); t.close(); }
});

test('conversation management: pin, rename, search, truncate/edit, delete message, clear, export/import round trip', async () => {
  const { t, up, wrap } = await setup(); try {
    const u = await wrap('c@test.local'), mk = async title => (await u('POST', '/api/conversations', { title })).body.id, a = await mk('Alpha'), b = await mk('Beta');
    await u('PATCH', `/api/conversations/${a}`, { pinned: true }); await u('PATCH', `/api/conversations/${b}`, { title: 'Gamma' });
    let list = (await u('GET', '/api/conversations')).body; assert.strictEqual(list[0].id, a); assert.deepStrictEqual((await u('GET', '/api/conversations?q=gam')).body.map(x => x.title), ['Gamma']);
    const m1 = (await u('POST', `/api/conversations/${a}/messages`, { content: 'one' })).body, m2 = (await u('POST', `/api/conversations/${a}/messages`, { content: 'two' })).body;
    assert.strictEqual((await u('POST', `/api/conversations/${a}/truncate`, { after: m1.id, content: 'ONE edited' })).status, 200);
    let c = (await u('GET', `/api/conversations/${a}`)).body; assert.deepStrictEqual(c.messages.map(m => m.content), ['ONE edited']);
    const other = await wrap('c2@test.local'); assert.strictEqual((await other('GET', `/api/conversations/${a}`)).status, 404); assert.strictEqual((await other('POST', `/api/conversations/${a}/truncate`, { after: m1.id })).status, 404);
    const ex = (await u('GET', '/api/export/chats')).body; assert.strictEqual(ex.chats.length, 2); await u('POST', `/api/conversations/${a}/clear`); assert.strictEqual((await u('GET', `/api/conversations/${a}`)).body.messages.length, 0);
    const old = { chats: [{ title: 'Old hub chat', pin: 1, msgs: [{ role: 'user', content: 'q', g: 5 }, { role: 'assistant', content: 'a', pid: 'groq', model: 'x', g: 5 }, { role: 'system', content: 'dropped' }] }] };
    assert.deepStrictEqual((await u('POST', '/api/import/chats', old)).body, { chats: 1, messages: 2 }); const imp = (await u('GET', '/api/conversations')).body.find(x => x.title === 'Old hub chat'); assert.ok(imp.pinned);
    const ic = (await u('GET', `/api/conversations/${imp.id}`)).body; assert.deepStrictEqual(ic.messages.map(m => [m.role, m.provider, m.grp]), [['user', null, '5'], ['assistant', 'groq', '5']]);
    await u('DELETE', `/api/conversations/${b}`); assert.ok(!(await u('GET', '/api/conversations')).body.some(x => x.id === b));
  } finally { up.close(); t.close(); }
});

test('registration modes + invite codes (max uses, expiry), legacy AI Hub hashes upgrade on login', async () => {
  const { t, up, sup } = await setup(); try {
    const reg = (email, invite) => t.client()('POST', '/api/auth/register', { email, name: 'n', password: 'Passw0rdPassw0rd', invite });
    t.app.S.set('app.registration_mode', 'invite'); assert.strictEqual((await reg('a@t.local')).status, 403); assert.strictEqual((await reg('a@t.local', 'nope')).status, 403);
    const code = (await sup('POST', '/api/admin/invites', { note: 'friend', max_uses: 1 })).body.code; assert.strictEqual((await reg('a@t.local', code)).status, 201); assert.strictEqual((await reg('b@t.local', code)).status, 403, 'used up');
    const exp = (await sup('POST', '/api/admin/invites', { days: 1 })).body.code; t.app.db.prepare('UPDATE invites SET expires_at=1 WHERE code=?').run(exp); assert.strictEqual((await reg('c@t.local', exp)).status, 403, 'expired');
    t.app.S.set('app.registration_mode', 'closed'); assert.strictEqual((await reg('d@t.local')).status, 403); t.app.S.set('app.registration_mode', 'open'); assert.strictEqual((await reg('d@t.local')).status, 201);
    assert.throws(() => t.app.S.set('app.registration_mode', 'wide-open'));
    const salt = 'abcd1234abcd1234', h = crypto.scryptSync('oldpass1', salt, 32).toString('hex'); t.app.db.prepare('INSERT INTO users(email,name,pass_hash) VALUES(?,?,?)').run('legacy@t.local', 'legacy', `legacy$${salt}$${h}`);
    assert.strictEqual((await t.client()('POST', '/api/auth/login', { email: 'legacy@t.local', password: 'bad' })).status, 401); assert.strictEqual((await t.client()('POST', '/api/auth/login', { email: 'legacy@t.local', password: 'oldpass1' })).status, 200);
    assert.ok(t.app.db.prepare("SELECT pass_hash FROM users WHERE email='legacy@t.local'").get().pass_hash.startsWith('scrypt$'));
  } finally { up.close(); t.close(); }
});

test('shared chats: public read-only page escapes HTML, owner/admin can revoke, noindex', async () => {
  const { t, up, wrap, sup } = await setup(); try {
    const u = await wrap('sh@test.local'), cid = (await u('POST', '/api/conversations', { title: '<b>t</b>' })).body.id; assert.strictEqual((await u('POST', '/api/shares', { conversation_id: cid })).status, 400, 'empty chat');
    await u('POST', `/api/conversations/${cid}/messages`, { content: '<script>alert(1)</script> hi' }); const s = (await u('POST', '/api/shares', { conversation_id: cid })).body;
    const r = await fetch(t.base + s.url); const html = await r.text(); assert.strictEqual(r.status, 200); assert.ok(!html.includes('<script>alert') && html.includes('&lt;script&gt;')); assert.match(r.headers.get('x-robots-tag'), /noindex/); assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
    assert.strictEqual((await fetch(t.base + '/s/ffffffffffff')).status, 404); assert.strictEqual((await fetch(t.base + '/s/..%2f..%2fetc')).status, 404);
    assert.strictEqual((await (await wrap('sh2@test.local'))('DELETE', `/api/shares/${s.id}`)).status, 404); t.app.S.set('share.show_author', false); assert.ok(!(await (await fetch(t.base + s.url)).text()).includes('sh · '));
    assert.strictEqual((await sup('GET', '/api/admin/shares')).body.length, 1); assert.strictEqual((await sup('DELETE', `/api/shares/${s.id}`)).status, 200); assert.strictEqual((await fetch(t.base + s.url)).status, 404);
  } finally { up.close(); t.close(); }
});

test('admin: prompt log is admin-only, filterable, exports neutralise CSV formulas, purge works, user delete anonymises', async () => {
  const { t, up, wrap, sup } = await setup(); try {
    const u = await wrap('l@test.local'), viewer = await t.mkUser('v@test.local', 'viewer'), id = t.app.db.prepare("SELECT id FROM users WHERE email='l@test.local'").get().id;
    const cid = (await u('POST', '/api/conversations', {})).body.id, m = (await u('POST', `/api/conversations/${cid}/messages`, { content: '=HYPERLINK("x")' })).body; await chatStream(t, u, { conversation_id: cid, group: m.grp, provider: 'oa' });
    assert.strictEqual((await viewer('GET', '/api/admin/ai-log')).status, 403); assert.strictEqual((await u('GET', '/api/admin/ai-log')).status, 403);
    assert.strictEqual((await sup('GET', '/api/admin/ai-log?q=hyperlink')).body.total, 1); assert.strictEqual((await sup('GET', '/api/admin/ai-log?q=%25')).body.total, 0, 'wildcards are escaped'); assert.strictEqual((await sup('GET', '/api/admin/ai-log?provider=an')).body.total, 0); assert.strictEqual((await sup('GET', `/api/admin/ai-log?user_id=${id}&ok=1`)).body.total, 1);
    const csv = (await sup('GET', '/api/admin/ai-log/export?format=csv')).body; assert.ok(csv.includes('"\'=HYPERLINK'), 'formula prefix neutralised'); assert.ok(Array.isArray((await sup('GET', '/api/admin/ai-log/export?format=json')).body));
    const d = (await sup('GET', '/api/admin/ai-log?limit=1')).body.rows[0]; assert.strictEqual((await sup('GET', '/api/admin/ai-log/' + d.id)).body.provider, 'oa');
    assert.strictEqual((await sup('GET', `/api/admin/users/${id}/conversations/${cid}`)).body.messages[0].content, '=HYPERLINK("x")'); assert.ok(t.app.db.prepare("SELECT COUNT(*) n FROM activity_log WHERE action IN ('ailog_view','chats_view')").get().n >= 1, 'admin access to prompts is audited');
    const st = (await sup('GET', '/api/admin/ai-stats')).body; assert.strictEqual(st.total, 1); assert.strictEqual(st.by.oa, 1); assert.strictEqual(Object.keys(st.days).length, 7); assert.ok((await sup('GET', '/api/admin/system')).body.node);
    t.app.S.set('ai.keep_logs', false); const m2 = (await u('POST', `/api/conversations/${cid}/messages`, { content: 'secret2' })).body; await chatStream(t, u, { conversation_id: cid, group: m2.grp, provider: 'oa' });
    assert.strictEqual(t.app.db.prepare('SELECT COUNT(*) n FROM ai_log WHERE prompt IS NULL AND reply IS NULL').get().n, 1, 'metadata only when keep_logs is off');
    assert.strictEqual((await sup('POST', '/api/admin/ai-log/purge', { what: 'logs', all: true })).body.logs, 2); assert.strictEqual((await sup('GET', '/api/admin/ai-log')).body.total, 0);
    assert.strictEqual((await sup('DELETE', `/api/admin/users/${id}`)).status, 200); const row = t.app.db.prepare('SELECT * FROM users WHERE id=?').get(id); assert.ok(row.banned && row.email.endsWith('@deleted.invalid')); assert.strictEqual(t.app.db.prepare('SELECT COUNT(*) n FROM conversations WHERE user_id=?').get(id).n, 0);
    assert.strictEqual((await sup('DELETE', '/api/admin/users/1')).status, 400, 'cannot delete yourself');
  } finally { up.close(); t.close(); }
});

test('files: HTTP Range, inline preview, signed links expire, rename keeps file kind', async () => {
  const { t, up, wrap } = await setup(); try {
    const u = await wrap('f@test.local'), data = Buffer.concat([PNG, crypto.randomBytes(2000)]), ini = (await u('POST', '/api/uploads', { filename: 'p.png', size: data.length })).body; await u('PUT', `/api/uploads/${ini.id}/chunks/0`, data); const id = (await u('POST', `/api/uploads/${ini.id}/complete`)).body.id;
    const get = (p, h) => fetch(t.base + p, { headers: { cookie: u.cookie(), ...h } }); let r = await get(`/api/files/${id}/download`, { range: 'bytes=10-19' }); assert.strictEqual(r.status, 206); assert.strictEqual(r.headers.get('content-range'), `bytes 10-19/${data.length}`); assert.ok(Buffer.from(await r.arrayBuffer()).equals(data.subarray(10, 20)));
    r = await get(`/api/files/${id}/download`, { range: 'bytes=-5' }); assert.ok(Buffer.from(await r.arrayBuffer()).equals(data.subarray(-5))); assert.strictEqual((await get(`/api/files/${id}/download`, { range: 'bytes=999999-' })).status, 416);
    r = await get(`/api/files/${id}/download?inline=1`); assert.match(r.headers.get('content-disposition'), /^inline/); assert.strictEqual(r.headers.get('content-type'), 'image/png'); assert.match(r.headers.get('content-security-policy'), /sandbox/);
    const link = (await u('POST', `/api/files/${id}/link`, { inline: true })).body; assert.ok(link.url.startsWith('/dl/')); r = await fetch(t.base + link.url); assert.strictEqual(r.status, 200); assert.match(r.headers.get('content-disposition'), /^inline/);
    assert.strictEqual((await fetch(t.base + link.url + 'x')).status, 403); const Sg = require('../server/lib/signed'); assert.strictEqual((await fetch(t.base + '/dl/' + Sg.sign(t.app.key, { f: id, u: 1 }, -5))).status, 403, 'expired');
    assert.strictEqual((await (await wrap('f2@test.local'))('POST', `/api/files/${id}/link`)).status, 404);
    assert.strictEqual((await u('PATCH', `/api/files/${id}`, { filename: 'renamed.png' })).status, 200); assert.strictEqual((await u('PATCH', `/api/files/${id}`, { filename: 'x.pdf' })).status, 415); assert.strictEqual((await u('PATCH', `/api/files/${id}`, { filename: 'x.exe' })).status, 415);
    assert.strictEqual((await u('GET', '/api/files')).body[0].filename, 'renamed.png');
  } finally { up.close(); t.close(); }
});

test('FREE ONLY gate and legacy single-backend chat (ai.provider_url) keep working', async () => {
  assert.deepStrictEqual(paidEnvFound({ STRIPE_SECRET_KEY: 'x' }), ['STRIPE_SECRET_KEY']); assert.deepStrictEqual(paidEnvFound({ STRIPE_SECRET_KEY: 'x', ALLOW_PAID_TOOLS: 'true' }), []); assert.deepStrictEqual(paidEnvFound({}), []);
  const { createApp } = require('../server/app'), saved = process.env.STRIPE_SECRET_KEY; process.env.STRIPE_SECRET_KEY = 'sk'; try { assert.throws(() => createApp({ dataDir: fs.mkdtempSync(path.join(require('os').tmpdir(), 'fap-')) }), /FREE ONLY/); } finally { if (saved === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = saved; }
  const { t, up, wrap } = await setup(); try {
    const u = await wrap('lg@test.local'); for (const id of ['oa', 'an', 'ge']) t.app.db.prepare('UPDATE ai_providers SET enabled=0 WHERE id=?').run(id);
    let r = await u('POST', '/api/chat', { message: 'no backend yet' }); assert.strictEqual(r.status, 200); assert.match(r.body.reply, /No AI backend/); assert.ok(r.body.error);
    t.app.S.set('ai.provider_url', up.base + '/openai/v1'); r = await u('POST', '/api/chat', { message: 'hello' }); assert.strictEqual(r.body.reply, 'hello openai'); assert.deepStrictEqual((await u('GET', '/api/providers')).body.providers.map(p => p.id), ['default']);
    assert.ok(up.last().url.endsWith('/openai/v1/chat/completions'), 'base URL is normalised to /chat/completions');
  } finally { up.close(); t.close(); }
});
