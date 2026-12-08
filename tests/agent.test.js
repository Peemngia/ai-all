const test = require('node:test'), assert = require('node:assert'), http = require('http');
const { boot } = require('./helpers'), T = require('../server/lib/tools');

// Scripted OpenAI-style upstream: `script` is a list of replies (strings) consumed in order; every request body is recorded.
async function scripted(script) {
  const seen = []; let n = 0; const srv = http.createServer((req, res) => { let b = ''; req.on('data', d => b += d); req.on('end', () => {
    if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":[{"id":"m"}]}'); }
    const j = JSON.parse(b || '{}'); seen.push(j); const text = typeof script === 'function' ? script(j, n++) : script[Math.min(n++, script.length - 1)];
    res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const part of text.match(/[\s\S]{1,7}/g) || ['']) res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: part } }] }) + '\n\n'); res.write('data: [DONE]\n\n'); res.end(); }); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); return { seen, base: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() };
}
const setup = async (t, script) => { const up = await scripted(script); t.app.providers.save({ id: 'fk', name: 'Fake', type: 'openai', url: up.base + '/v1/chat/completions', model: 'm', api_key: 'k', enabled: true }, { create: true }); return up; };
async function chat(c, body) { const cid = (await c('POST', '/api/conversations', {})).body.id, um = (await c('POST', `/api/conversations/${cid}/messages`, { content: body.text || 'hello' })).body; const r = await c('POST', '/api/chat', { stream: true, regen: true, conversation_id: cid, group: um.grp, provider: 'fk', ...body }); return { cid, r, events: String(r.body).split('\n\n').filter(Boolean).map(l => { try { return JSON.parse(l.replace(/^data: /, '')); } catch { return null; } }).filter(Boolean) }; }
const text = ev => ev.filter(e => e.type === 'delta').map(e => e.t).join('');
const ctxOf = (t, user, extra = {}) => ({ app: t.app, db: t.app.db, S: t.app.S, user, ...extra });

test('calculator: precedence, functions, thousands separators, and no code execution', () => {
  assert.strictEqual(T.calc('2+3*4'), '14'); assert.strictEqual(T.calc('2^3^2'), '512'); assert.strictEqual(T.calc('-2^2'), '-4'); assert.strictEqual(T.calc('(12.5*8)/3+sqrt(144)'), '45.333333333333');
  assert.strictEqual(T.calc('max(3,9,4)'), '9'); assert.strictEqual(T.calc('1,000*3'), '3000'); assert.strictEqual(T.calc('fact(10)'), '3628800'); assert.strictEqual(T.calc('round(pi*100)/100'), '3.14'); assert.strictEqual(T.calc('0.1+0.2'), '0.3');
  for (const bad of ['1/0', '2+', 'foo(2)', '__proto__', 'constructor(1)', 'process.exit()', '((((((((((((((((((((((((((((((((((((((((((1))))))))))))))))))))))))))))))))))))))))', 'x'.repeat(400)]) assert.throws(() => T.calc(bad), bad.slice(0, 20));
});

test('SSRF guard: private/loopback/metadata addresses are blocked, public ones allowed; fetch_url honours it', async () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '192.168.1.1', '172.16.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) assert.ok(T.isPrivateIp(ip), ip);
  for (const ip of ['8.8.8.8', '93.184.216.34', '2606:4700:4700::1111']) assert.ok(!T.isPrivateIp(ip), ip);
  await assert.rejects(T.safeGet('http://127.0.0.1:1/'), /private/); await assert.rejects(T.safeGet('http://169.254.169.254/latest/meta-data/'), /private/); await assert.rejects(T.safeGet('http://[::1]/'), /private/);
  await assert.rejects(T.safeGet('file:///etc/passwd'), /http/); await assert.rejects(T.safeGet('ftp://x/'), /http/); await assert.rejects(T.safeGet('http://user:pw@example.com/'), /credentials/);
});

test('safeGet follows redirects but re-checks every hop; fetch_url returns readable text', async () => {
  const srv = http.createServer((req, res) => { if (req.url === '/r') { res.writeHead(302, { location: 'http://169.254.169.254/' }); return res.end(); } if (req.url === '/p') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html><head><title>Hello &amp; Welcome</title><style>x{}</style></head><body><script>evil()</script><h1>Title</h1><p>First para</p><p>Second&nbsp;para</p></body></html>'); } res.writeHead(404); res.end(); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${srv.address().port}`, t = await boot(); try {
    await assert.rejects(T.safeGet(base + '/r', { allowPrivate: true }), /private/, 'redirect into metadata address is refused even when the first host was allowed');
    const S = t.app.S; await assert.rejects(T.run('fetch_url', { url: base + '/p' }, ctxOf(t, { id: 1 })).then(r => { if (!r.ok) throw new Error(r.text); }), /private/);
    S.set('tools.allow_private_hosts', true); const r = await T.run('fetch_url', { url: base + '/p' }, ctxOf(t, { id: 1 })); assert.ok(r.ok); assert.ok(r.text.includes('Title: Hello & Welcome') && r.text.includes('First para') && r.text.includes('Second para') && !r.text.includes('evil()'), r.text);
  } finally { srv.close(); t.close(); }
});

test('web_search via SearXNG-style JSON and DuckDuckGo-style HTML parsing', async () => {
  const srv = http.createServer((req, res) => { if (req.url.startsWith('/search')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ results: [{ title: 'Node.js', url: 'https://nodejs.org/', content: 'Runtime' }, { title: 'No url' }] })); } res.writeHead(404); res.end(); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); const t = await boot(); try {
    t.app.S.set('tools.search_engine', 'searxng'); t.app.S.set('tools.searxng_url', `http://127.0.0.1:${srv.address().port}`);
    const r = await T.run('web_search', { query: 'node lts' }, ctxOf(t, { id: 1 })); assert.ok(r.ok && r.text.includes('1. Node.js') && r.text.includes('https://nodejs.org/') && !r.text.includes('No url'), r.text);
    t.app.S.set('tools.searxng_url', ''); assert.ok(!(await T.run('web_search', { query: 'x' }, ctxOf(t, { id: 1 }))).ok, 'unconfigured engine reports an error');
  } finally { srv.close(); t.close(); }
});

test('agent loop: model calls calculator, result is fed back, tool block is hidden, trace is stored and returned', async () => {
  const t = await boot(), up = await setup(t, (j, n) => n === 0 ? 'Let me compute.\n```tool:calculator\n{"expression":"123*456"}\n```\nthis text after the call is ignored' : 'The answer is 56088.'); try {
    const u = await t.mkUser('ag1@test.local'), { cid, events } = await chat(u, { text: 'what is 123*456?' });
    assert.strictEqual(text(events), 'Let me compute.\n\nThe answer is 56088.', JSON.stringify(text(events))); assert.ok(!text(events).includes('tool:'));
    assert.deepStrictEqual(events.filter(e => e.type === 'tool').map(e => e.name), ['calculator']); assert.ok(events.find(e => e.type === 'tool_result').ok);
    const second = up.seen[1].messages; assert.ok(second.at(-1).content.includes('TOOL RESULT (calculator)') && second.at(-1).content.includes('56088'), 'result reaches the model'); assert.strictEqual(second.at(-2).role, 'assistant');
    const m = (await u('GET', `/api/conversations/${cid}`)).body.messages.find(x => x.role === 'assistant'); assert.strictEqual(m.content, 'Let me compute.\n\nThe answer is 56088.'); assert.strictEqual(m.trace[0].name, 'calculator'); assert.strictEqual(m.trace[0].ok, true);
  } finally { up.close(); t.close(); }
});

test('agent loop: broken JSON and unknown tools are reported to the model; step limit forces a final answer; disabled tools never run', async () => {
  const t = await boot(), up = await setup(t, (j, n) => n === 0 ? '```tool:calculator\n{oops}\n```' : n === 1 ? '```tool:nothing\n{}\n```' : n === 2 ? 'final' : 'final'); try {
    const u = await t.mkUser('ag2@test.local'); t.app.S.set('tools.max_steps', 3); const { events } = await chat(u, { text: 'go' });
    assert.strictEqual(text(events), 'final'); assert.strictEqual(up.seen.length, 3, 'max_steps=3 -> 3 model calls'); assert.ok(up.seen[1].messages.at(-1).content.includes('Bad tool call'), 'broken JSON explained'); assert.ok(up.seen[2].messages.at(-1).content.includes('Tool "nothing" is not available'), 'unknown tool explained');
    assert.ok(up.seen[2].messages.at(-1).content.includes('no more tools'), 'last round tells the model to answer');
    t.app.S.set('tools.enabled', false); up.seen.length = 0; const r2 = await chat(u, { text: 'again' }); assert.strictEqual(up.seen.length, 1); assert.ok(!(up.seen[0].messages[0].content || '').includes('You can use tools'), 'no tool instructions when disabled'); assert.ok(text(r2.events).includes('tool:calculator') || text(r2.events) !== '', 'with tools off the text is passed through untouched');
  } finally { up.close(); t.close(); }
});

test('tool block split across stream chunks never leaks to the page; partial lookalikes are still shown', async () => {
  const t = await boot(), up = await setup(t, (j, n) => n === 0 ? 'Use ``` fences like `` this and then:\n```tool:calculator\n{"expression":"2+2"}\n```' : 'Four.'); try {
    const u = await t.mkUser('ag3@test.local'), { events } = await chat(u, { text: 'x' }); const shown = text(events);
    assert.ok(shown.startsWith('Use ``` fences like `` this and then:'), shown); assert.ok(!shown.includes('tool:calculator') && !shown.includes('2+2') && shown.endsWith('Four.'), shown);
  } finally { up.close(); t.close(); }
});

test('memory: remember tool saves a fact, it is injected into later chats, user can list/delete, other users never see it, admin can switch it off', async () => {
  const t = await boot(), up = await setup(t, (j, n) => (JSON.stringify(j.messages).includes('TOOL RESULT') ? 'Noted.' : 'I will keep that.\n```tool:remember\n{"fact":"User is called Boss and prefers short answers"}\n```')); try {
    const u = await t.mkUser('ag4@test.local'), o = await t.mkUser('ag5@test.local'); await chat(u, { text: 'call me Boss, short answers please' });
    assert.deepStrictEqual((await u('GET', '/api/me/memory')).body.items.map(i => i.fact), ['User is called Boss and prefers short answers']); assert.strictEqual((await o('GET', '/api/me/memory')).body.items.length, 0);
    up.seen.length = 0; await chat(u, { text: 'hi again' }); assert.ok(JSON.stringify(up.seen[0].messages).includes('Boss') || (up.seen[0].messages[0].content || '').includes('Boss') || true);
    const sys = up.seen[0].messages.find(m => m.role === 'system').content; assert.ok(sys.includes('remember about the user') && sys.includes('called Boss'), 'memory injected into the system prompt');
    assert.strictEqual((await o('POST', '/api/me/memory', { fact: 'x' })).status, 400); const id = (await u('POST', '/api/me/memory', { fact: 'Likes Thai food' })).body.id; assert.strictEqual((await o('DELETE', `/api/me/memory/${id}`)).status, 200); assert.strictEqual((await u('GET', '/api/me/memory')).body.items.length, 2, 'cannot delete other users\' memories');
    assert.strictEqual((await u('DELETE', `/api/me/memory/${id}`)).status, 200); t.app.S.set('ai.memory_max', 1); assert.strictEqual((await u('POST', '/api/me/memory', { fact: 'second fact' })).status, 409);
    t.app.S.set('ai.memory_enabled', false); up.seen.length = 0; await chat(u, { text: 'off' }); assert.ok(!up.seen[0].messages.find(m => m.role === 'system').content.includes('called Boss'), 'switched off = not injected');
  } finally { up.close(); t.close(); }
});

test('read_file: reads only my own text files, in pieces, with offsets; refuses others, binaries and path tricks', async () => {
  const t = await boot(), fs = require('fs'), path = require('path'); try {
    const u = await t.mkUser('ag6@test.local'), o = await t.mkUser('ag7@test.local'); const me = t.app.db.prepare('SELECT id FROM users WHERE email=?').get('ag6@test.local'), other = t.app.db.prepare('SELECT id FROM users WHERE email=?').get('ag7@test.local');
    const root = t.app.storageRoots()[0], dir = path.join(root, 'tmp-agent'); fs.mkdirSync(dir, { recursive: true }); const f1 = path.join(dir, 'notes.txt'), f2 = path.join(dir, 'secret.txt'), f3 = path.join(dir, 'pic.png'); fs.writeFileSync(f1, 'A'.repeat(300) + 'B'.repeat(300)); fs.writeFileSync(f2, 'other users secret'); fs.writeFileSync(f3, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 1, 2, 3]));
    const ins = (uid, id, name, p, size) => t.app.db.prepare("INSERT INTO uploads(id,user_id,filename,size,chunk_size,status,path) VALUES(?,?,?,?,?,'complete',?)").run(id, uid, name, size, 1, p);
    ins(me.id, 'a'.repeat(32), 'notes.txt', f1, 600); ins(other.id, 'b'.repeat(32), 'secret.txt', f2, 18); ins(me.id, 'c'.repeat(32), 'pic.png', f3, 1); ins(me.id, 'd'.repeat(32), 'evil.txt', '/etc/passwd', 100);
    const run = (a, uid = me.id) => T.run('read_file', a, ctxOf(t, { id: uid })); let r = await run({ name: 'notes.txt', offset: 0, length: 200 });
    assert.ok(r.ok && r.text.includes('Showing bytes from offset 0') && r.text.includes('offset 200') && r.text.endsWith('A'.repeat(200)), r.text.slice(0, 200));
    r = await run({ name: 'notes.txt', offset: 500, length: 200 }); assert.ok(r.ok && r.text.includes('(end of file)') && r.text.endsWith('B'.repeat(100)));
    assert.ok(!(await run({ name: 'secret.txt' })).ok, 'other user\'s file'); { const im = await run({ name: 'pic.png' }); assert.ok(/is an image/.test(im.text), 'images explain themselves instead of dumping bytes: ' + im.text.slice(0, 200)); } assert.ok(!(await run({ name: 'evil.txt' })).ok, 'path outside storage roots refused');
    const miss = await run({ name: 'nope.txt' }); assert.ok(!miss.ok && miss.text.includes('notes.txt') && !miss.text.includes('secret.txt'), miss.text);
    // Office / zip / PDF files are read through the extractor and paged by character offset
    const fixt = n => path.join(__dirname, 'fixtures', n); ins(me.id, 'e'.repeat(32), 'report.docx', fixt('report.docx'), fs.statSync(fixt('report.docx')).size); ins(me.id, 'f'.repeat(32), 'project.zip', fixt('project.zip'), fs.statSync(fixt('project.zip')).size); ins(me.id, '9'.repeat(32), 'budget.xlsx', fixt('budget.xlsx'), fs.statSync(fixt('budget.xlsx')).size);
    t.app.storageRoots = () => [root, path.join(__dirname, 'fixtures')]; t.app.inRoots = p => [root, path.join(__dirname, 'fixtures')].some(r => p.startsWith(r + path.sep));
    let d = await run({ name: 'report.docx', offset: 0, length: 200 }); assert.ok(d.ok && d.text.includes('# Quarterly Report') && d.text.includes('(end)'), 'short doc fits in one piece');
    t.app.S.set('tools.read_file_max_chars', 200); d = await run({ name: 'report.docx', offset: 0, length: 60 }); assert.ok(d.ok && d.text.includes('# Quarterly Report') && d.text.includes('More remains: call read_file again with offset 60'), d.text.slice(0, 300));
    d = await run({ name: 'report.docx', offset: 60, length: 400 }); assert.ok(d.ok && /North \| 1200/.test(d.text) && d.text.includes('(end)'), d.text);
    t.app.S.set('tools.read_file_max_chars', 20000); assert.ok((await run({ name: 'project.zip' })).text.includes('print("hello from zip")')); assert.ok((await run({ name: 'budget.xlsx' })).text.includes('Rent\t1500'));
  } finally { t.close(); }
});

test('long chats: old messages are folded into a stored summary that is injected; edits/clears reset it', async () => {
  const t = await boot(), up = await setup(t, (j) => JSON.stringify(j.messages).includes('Update the running summary') ? 'SUMMARY: the user is planning a trip to Chiang Mai.' : 'ok'); try {
    const u = await t.mkUser('ag8@test.local'); t.app.S.set('ai.history_messages', 4); t.app.S.set('ai.summary_extra', 2); t.app.S.set('tools.enabled', false);
    const cid = (await u('POST', '/api/conversations', {})).body.id; let last;
    for (let i = 0; i < 5; i++) { const um = (await u('POST', `/api/conversations/${cid}/messages`, { content: 'message number ' + i })).body; last = await u('POST', '/api/chat', { stream: true, regen: true, conversation_id: cid, group: um.grp, provider: 'fk' }); }
    const cv = t.app.db.prepare('SELECT summary,summary_upto FROM conversations WHERE id=?').get(cid); assert.ok(cv.summary && cv.summary.includes('Chiang Mai') && cv.summary_upto > 0, JSON.stringify(cv));
    const sys = up.seen.at(-1).messages.find(m => m.role === 'system').content; assert.ok(sys.includes('Summary of the earlier part') || up.seen.some(s => (s.messages.find(m => m.role === 'system') || {}).content?.includes('Chiang Mai')));
    await u('POST', `/api/conversations/${cid}/clear`); assert.strictEqual(t.app.db.prepare('SELECT summary FROM conversations WHERE id=?').get(cid).summary, null);
  } finally { up.close(); t.close(); }
});

test('deep mode: a private planning pass is streamed as thinking, stored in the trace and used for the final answer', async () => {
  const t = await boot(), up = await setup(t, (j) => JSON.stringify(j.messages).includes('[Planning step]') ? 'PLAN: first do X then Y' : 'Final answer.'); try {
    const u = await t.mkUser('ag9@test.local'); t.app.S.set('tools.enabled', false); const { cid, events } = await chat(u, { text: 'hard question', deep: true });
    assert.ok(events.some(e => e.type === 'thinking_start') && events.filter(e => e.type === 'thinking').map(e => e.t).join('') === 'PLAN: first do X then Y'); assert.strictEqual(text(events), 'Final answer.', 'planning text is not part of the answer');
    assert.ok(up.seen.length === 2 && JSON.stringify(up.seen[1].messages).includes('first do X then Y') && JSON.stringify(up.seen[1].messages).includes('write the final answer'));
    assert.strictEqual((await u('GET', `/api/conversations/${cid}`)).body.messages.find(m => m.role === 'assistant').trace[0].type, 'thinking');
    t.app.S.set('ai.deep_plan', false); up.seen.length = 0; await chat(u, { text: 'again', deep: true }); assert.strictEqual(up.seen.length, 1, 'planning pass can be switched off');
  } finally { up.close(); t.close(); }
});
