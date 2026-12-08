const test = require('node:test'), assert = require('node:assert'), http = require('http');
const { boot } = require('./helpers'), Smart = require('../server/lib/smart');

// Upstream that records the system prompt it received and answers with a fixed text (also used for title generation).
async function upstream() {
  const seen = []; const srv = http.createServer((req, res) => { let b = ''; req.on('data', d => b += d); req.on('end', () => {
    if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":[{"id":"m"}]}'); }
    const j = JSON.parse(b || '{}'); seen.push(j); const isTitle = JSON.stringify(j.messages).includes('Write a short title');
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: isTitle ? '"Trip to Chiang Mai."' : 'sure' } }] }) + '\n\ndata: [DONE]\n\n'); res.end(); }); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); return { seen, base: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() };
}
const setup = async t => { const up = await upstream(); t.app.providers.save({ id: 'fk', name: 'Fake', type: 'openai', url: up.base + '/v1/chat/completions', model: 'm', api_key: 'k', enabled: true }, { create: true }); return up; };
const sysOf = j => (j.messages.find(m => m.role === 'system') || {}).content || '';
async function chat(c, body) { const cid = (await c('POST', '/api/conversations', {})).body.id, um = (await c('POST', `/api/conversations/${cid}/messages`, { content: body.text || 'hello' })).body; const r = await c('POST', '/api/chat', { stream: true, regen: true, conversation_id: cid, group: um.grp, provider: 'fk', ...body }); return { cid, r }; }

test('smart prompt: quality rules, date, file convention, deep mode and custom instructions are included only when enabled', () => {
  const S = new Map([['ai.smart_enabled', true], ['ai.smart_prompt', ''], ['ai.system_prompt', 'BASE'], ['ai.custom_instructions_enabled', true], ['ai.custom_instructions_max', 20], ['ai.deep_enabled', true], ['ai.file_output', true], ['ai.allow_user_system_prompt', true], ['ai.max_system_chars', 100]]), SS = { get: k => S.get(k) };
  const s = Smart.build({ S: SS, user: {}, b: { deep: true, tz: 'Asia/Bangkok', lang: 'th', system: 'USERSYS' }, instructions: 'Call me Boss. ' + 'x'.repeat(50) });
  for (const need of ['Never invent facts', 'Current date and time', 'Asia/Bangkok', 'BASE', 'Call me Boss', 'Deep-thinking mode is ON', 'file:<filename>', 'USERSYS']) assert.ok(s.includes(need), need);
  assert.ok(!s.includes('x'.repeat(30)), 'instructions truncated to the admin limit');
  S.set('ai.smart_enabled', false); S.set('ai.deep_enabled', false); S.set('ai.file_output', false); S.set('ai.custom_instructions_enabled', false);
  assert.strictEqual(Smart.build({ S: SS, user: {}, b: { deep: true, system: '' }, instructions: 'Boss' }), 'BASE');
  assert.ok(!Smart.build({ S: { get: k => k === 'ai.smart_enabled' ? true : S.get(k) }, user: {}, b: { tz: 'Bad/../zone; DROP' } }).includes('DROP'), 'timezone input is validated');
});

test('chat sends the smart system prompt, per-user instructions and deep mode to the provider', async () => {
  const t = await boot(), up = await setup(t); try {
    const u = await t.mkUser('s1@test.local'); assert.strictEqual((await u('PUT', '/api/me/instructions', { instructions: 'Always answer like a pirate.' })).status, 200);
    await chat(u, { text: 'hi', deep: true, tz: 'Asia/Bangkok' }); const sys = sysOf(up.seen.at(-1));
    assert.ok(sys.includes('Never invent facts') && sys.includes('pirate') && sys.includes('Deep-thinking mode is ON') && sys.includes('file:<filename>'));
    await chat(u, { text: 'hi again' }); assert.ok(!sysOf(up.seen.at(-1)).includes('Deep-thinking'), 'deep mode is per request');
    t.app.S.set('ai.deep_enabled', false); await chat(u, { text: 'x', deep: true }); assert.ok(!sysOf(up.seen.at(-1)).includes('Deep-thinking'), 'admin can turn deep mode off');
    assert.strictEqual((await u('PUT', '/api/me/instructions', { instructions: 'x'.repeat(5000) })).status, 400);
    assert.strictEqual((await u('GET', '/api/me/instructions')).body.instructions, 'Always answer like a pirate.');
    const other = await t.mkUser('s2@test.local'); assert.strictEqual((await other('GET', '/api/me/instructions')).body.instructions, '', 'instructions are per user');
  } finally { up.close(); t.close(); }
});

test('AI-written chat title replaces the first-message title once, keeps manual renames', async () => {
  const t = await boot(), up = await setup(t); try {
    t.app.S.set('ai.ai_titles', true); const u = await t.mkUser('s3@test.local'); const { cid } = await chat(u, { text: 'plan my trip to chiang mai please' });
    for (let i = 0; i < 30 && (await u('GET', `/api/conversations/${cid}`)).body.title.startsWith('plan'); i++) await new Promise(r => setTimeout(r, 50));
    assert.strictEqual((await u('GET', `/api/conversations/${cid}`)).body.title, 'Trip to Chiang Mai');
    const c2 = await chat(u, { text: 'rename me' }); await u('PATCH', `/api/conversations/${c2.cid}`, { title: 'My name' }); await new Promise(r => setTimeout(r, 300));
    assert.strictEqual((await u('GET', `/api/conversations/${c2.cid}`)).body.title, 'My name');
  } finally { up.close(); t.close(); }
});

test('answer ratings: only my own AI answers, one rating per answer, visible to admin with per-model totals', async () => {
  const t = await boot(), up = await setup(t); try {
    const u = await t.mkUser('s4@test.local'), o = await t.mkUser('s5@test.local'), a = t.client(); await a.login('root@test.local', 'Sup3rSecretPass');
    const { cid } = await chat(u, { text: 'rate me' }), msgs = (await u('GET', `/api/conversations/${cid}`)).body.messages, ans = msgs.find(m => m.role === 'assistant');
    assert.strictEqual((await o('POST', `/api/messages/${ans.id}/rating`, { rating: 1 })).status, 404, 'cannot rate someone else\'s answer');
    assert.strictEqual((await u('POST', `/api/messages/${msgs[0].id}/rating`, { rating: 1 })).status, 404, 'user messages are not ratable');
    assert.strictEqual((await u('POST', `/api/messages/${ans.id}/rating`, { rating: 5 })).status, 400);
    assert.strictEqual((await u('POST', `/api/messages/${ans.id}/rating`, { rating: 1 })).status, 200); assert.strictEqual((await u('POST', `/api/messages/${ans.id}/rating`, { rating: -1, comment: 'wrong' })).status, 200);
    assert.strictEqual((await u('GET', `/api/conversations/${cid}`)).body.messages.find(m => m.id === ans.id).rating, -1);
    const f = (await a('GET', '/api/admin/answer-feedback')).body; assert.deepStrictEqual([f.summary[0].provider, f.summary[0].up, f.summary[0].down], ['fk', 0, 1]); assert.strictEqual(f.rows[0].comment, 'wrong'); assert.strictEqual((await u('GET', '/api/admin/answer-feedback')).status, 403);
    assert.strictEqual((await u('DELETE', `/api/messages/${ans.id}/rating`)).status, 200); assert.strictEqual((await a('GET', '/api/admin/answer-feedback')).body.rows.length, 0);
  } finally { up.close(); t.close(); }
});

test('feedback can be tagged with the system area; diagnostics report what is available', async () => {
  const t = await boot(); try {
    const u = await t.mkUser('s6@test.local'), a = t.client(); await a.login('root@test.local', 'Sup3rSecretPass');
    const id = (await u('POST', '/api/feedback', { kind: 'bug', area: 'files', title: 'Upload stuck', body: 'details' })).body.id; await u('POST', '/api/feedback', { kind: 'bug', area: 'not-an-area', title: 'Other thing', body: 'x' });
    assert.deepStrictEqual((await u('GET', '/api/feedback?area=files')).body.map(f => f.id), [id]); assert.strictEqual((await u('GET', `/api/feedback/${id}`)).body.area, 'files');
    assert.strictEqual((await u('GET', '/api/feedback')).body.find(f => f.title === 'Other thing').area, '', 'unknown areas are dropped');
    const d = (await a('GET', '/api/admin/diagnostics')).body; assert.ok(d.version && d.checks.find(c => c.id === 'node').ok && d.checks.find(c => c.id === 'database')); assert.strictEqual(d.upload_limit, t.app.S.get('upload.max_bytes')); assert.strictEqual((await u('GET', '/api/admin/diagnostics')).status, 403);
  } finally { t.close(); }
});

test('large uploads: limit comes from the admin setting (raise it and a 600 MB-class file is accepted, lower it and it is refused)', async () => {
  const t = await boot(); try {
    const c = await t.mkUser('s7@test.local'); t.app.S.set('upload.max_bytes', 3 * 1024 ** 3); t.app.S.set('upload.require_free_space', false);
    const ok = await c('POST', '/api/uploads', { filename: 'movie.mp4', size: 2 * 1024 ** 3 }); assert.strictEqual(ok.status, 201); assert.strictEqual(ok.body.chunks, Math.ceil(2 * 1024 ** 3 / t.app.S.get('upload.chunk_bytes')));
    assert.strictEqual((await c('POST', '/api/uploads', { filename: 'movie2.mp4', size: 3 * 1024 ** 3 + 1 })).status, 413);
    t.app.S.set('upload.max_bytes', 100 * 1024 ** 2); assert.strictEqual((await c('POST', '/api/uploads', { filename: 'a.mp4', size: 200 * 1024 ** 2 })).status, 413);
  } finally { t.close(); }
});

test('large uploads: not enough free disk space is refused politely before any data is sent', async () => {
  const t = await boot(); try { const c = await t.mkUser('s8@test.local'); t.app.S.set('upload.max_bytes', 1024 ** 4 / 2); t.app.S.set('upload.per_user_quota_bytes', 1024 ** 4);
    const r = await c('POST', '/api/uploads', { filename: 'huge.mp4', size: 400 * 1024 ** 3 }); assert.strictEqual(r.status, 507); assert.match(r.body.error, /free disk space/); } finally { t.close(); }
});
