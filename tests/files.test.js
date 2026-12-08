const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib'), { execFileSync } = require('child_process');
const { boot } = require('./helpers'); const Z = require('../server/lib/zip'); const St = require('../server/lib/storage');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fz-'));
// Hand-built STORED zip with arbitrary (even hostile) names and declared sizes, for attack fixtures.
function rawZip(items) { // items: [{name, data, declSize?, method?}]
  const parts = [], cd = []; let off = 0;
  for (const it of items) { const nb = Buffer.from(it.name), data = it.method === 8 ? zlib.deflateRawSync(it.data) : it.data, crc = zlib.crc32(it.data) >>> 0, usz = it.declSize ?? it.data.length;
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(it.method || 0, 8); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(usz, 22); lh.writeUInt16LE(nb.length, 26);
    parts.push(lh, nb, data); const h = Buffer.alloc(46); h.writeUInt32LE(0x02014b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(20, 6); h.writeUInt16LE(it.method || 0, 10); h.writeUInt32LE(crc, 16); h.writeUInt32LE(data.length, 20); h.writeUInt32LE(usz, 24); h.writeUInt16LE(nb.length, 28); h.writeUInt32LE(off, 42); cd.push(h, nb); off += 30 + nb.length + data.length; }
  const cdb = Buffer.concat(cd), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(items.length, 8); end.writeUInt16LE(items.length, 10); end.writeUInt32LE(cdb.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cdb, end]);
}
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
async function upload(c, name, buf) { const i = await c('POST', '/api/uploads', { filename: name, size: buf.length }); if (i.status !== 201) return i; const p = await c('PUT', `/api/uploads/${i.body.id}/chunks/0`, buf); assert.strictEqual(p.status, 200); const r = await c('POST', `/api/uploads/${i.body.id}/complete`); return { ...r, id: i.body.id }; }

test('zip writer -> reader round trip, and a real unzip accepts it', async () => {
  const d = tmp(), a = path.join(d, 'a.txt'), b = path.join(d, 'b.bin'); fs.writeFileSync(a, 'héllo ไทย'.repeat(1000)); fs.writeFileSync(b, require('crypto').randomBytes(300000));
  const out = path.join(d, 'o.zip'), ws = fs.createWriteStream(out); await Z.writeZip([{ name: 'dir/a.txt', file: a }, { name: 'b.bin', file: b }, { name: '../evil', file: a }], ws); await new Promise(r => ws.end(r));
  const l = Z.listZip(out); assert.deepStrictEqual(l.map(e => e.name), ['dir/a.txt', 'b.bin']); // unsafe name never written
  const x = path.join(d, 'x'); const rep = await Z.extractZip(out, x); assert.strictEqual(rep.files, 2); assert.ok(fs.readFileSync(path.join(x, 'b.bin')).equals(fs.readFileSync(b)));
  try { execFileSync('unzip', ['-tqq', out], { stdio: 'pipe' }); } catch (e) { if (e.code !== 'ENOENT') throw e; } // external validator when available
});
test('zip-slip, absolute, drive-letter, backslash, symlink-ish and blocked-extension entries are skipped, nothing escapes', async () => {
  const d = tmp(), z = path.join(d, 'evil.zip'); fs.writeFileSync(z, rawZip([{ name: '../escape.txt', data: Buffer.from('x') }, { name: '/abs.txt', data: Buffer.from('x') }, { name: 'C:\\win.txt', data: Buffer.from('x') }, { name: 'a\\..\\..\\b.txt', data: Buffer.from('x') }, { name: 'run.exe', data: Buffer.from('MZ') }, { name: 'ok/fine.txt', data: Buffer.from('fine') }]));
  const x = path.join(d, 'out'), rep = await Z.extractZip(z, x, { blockedExt: ['exe'] });
  assert.strictEqual(rep.files, 1); assert.strictEqual(rep.skipped.length, 5); assert.deepStrictEqual(fs.readdirSync(d).sort(), ['evil.zip', 'out']); assert.strictEqual(fs.readFileSync(path.join(x, 'ok/fine.txt'), 'utf8'), 'fine');
});
test('zip bombs: lying size header, ratio, total budget, corrupt data', async () => {
  const d = tmp(), big = Buffer.alloc(5 * 1024 * 1024);
  const lie = path.join(d, 'lie.zip'); fs.writeFileSync(lie, rawZip([{ name: 'a.bin', data: big, method: 8, declSize: 10 }])); await assert.rejects(Z.extractZip(lie, path.join(d, 'o1')), /declared size|corrupt/); assert.ok(!fs.existsSync(path.join(d, 'o1/a.bin')));
  const ratio = path.join(d, 'ratio.zip'); fs.writeFileSync(ratio, rawZip([{ name: 'a.bin', data: Buffer.alloc(40 * 1024 * 1024), method: 8 }])); await assert.rejects(Z.extractZip(ratio, path.join(d, 'o2')), /ratio/);
  await assert.rejects(Z.extractZip(ratio, path.join(d, 'o3'), { maxRatio: 1e9, maxTotalBytes: 1024 }), /beyond the allowed size/);
  const bad = path.join(d, 'bad.zip'); const buf = rawZip([{ name: 'a.txt', data: Buffer.from('hello world') }]); buf[30 + 5 + 2] ^= 0xff; fs.writeFileSync(bad, buf); await assert.rejects(Z.extractZip(bad, path.join(d, 'o4')), /corrupt/);
  assert.throws(() => Z.listZip(__filename), /not a zip/);
});

test('files API: list, safe download, trash/restore/purge, ownership, containment, blocked types', async () => {
  const t = await boot(); try {
    const a = await t.mkUser('a@test.local'), b = await t.mkUser('b@test.local');
    const up = await upload(a, 'pic.png', PNG); assert.strictEqual(up.status, 200);
    assert.strictEqual((await upload(a, 'run.exe', Buffer.from('MZ'))).status, 415);
    assert.strictEqual((await upload(a, 'fake.png', Buffer.from('not a png at all'))).status, 415); // magic bytes
    const list = (await a('GET', '/api/files')).body; assert.strictEqual(list.length, 1);
    const dl = await fetch(t.base + `/api/files/${up.id}/download`, { headers: { cookie: '' } }); assert.strictEqual(dl.status, 401);
    assert.strictEqual((await b('GET', `/api/files/${up.id}/download`)).status, 404); // someone else's file
    // authenticated download via raw fetch to inspect headers
    const login = await fetch(t.base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'a@test.local', password: 'Passw0rdPassw0rd' }) }); const ck = login.headers.getSetCookie().map(c => c.split(';')[0]).filter(c => c.startsWith('sid=')).join('');
    const ok = await fetch(t.base + `/api/files/${up.id}/download`, { headers: { cookie: ck } }); assert.strictEqual(ok.status, 200); assert.strictEqual(ok.headers.get('content-type'), 'image/png'); assert.match(ok.headers.get('content-disposition'), /^attachment/); assert.strictEqual(ok.headers.get('x-content-type-options'), 'nosniff'); assert.ok(Buffer.from(await ok.arrayBuffer()).equals(PNG));
    // stored path pointing outside every storage root is refused (defence in depth)
    const secret = path.join(tmp(), 'secret.png'); fs.writeFileSync(secret, PNG); t.app.db.prepare('UPDATE uploads SET path=? WHERE id=?').run(secret, up.id); assert.strictEqual((await a('GET', `/api/files/${up.id}/download`)).status, 404);
    t.app.db.prepare('UPDATE uploads SET path=? WHERE id=?').run(path.join(t.app.dataDir, 'uploads', up.id, 'pic.png'), up.id);
    // trash lifecycle
    assert.strictEqual((await a('DELETE', `/api/files/${up.id}`)).status, 200); assert.strictEqual((await a('GET', '/api/files')).body.length, 0); const tr = (await a('GET', '/api/files?trash=1')).body; assert.strictEqual(tr.length, 1); assert.ok(tr[0].purge_at > tr[0].deleted_at);
    assert.strictEqual((await a('GET', `/api/files/${up.id}/download`)).status, 404); assert.strictEqual((await b('POST', `/api/files/${up.id}/restore`)).status, 404);
    assert.strictEqual((await a('POST', `/api/files/${up.id}/restore`)).status, 200); assert.strictEqual((await a('GET', '/api/files')).body.length, 1);
    await a('DELETE', `/api/files/${up.id}`); t.app.db.prepare('UPDATE uploads SET deleted_at=unixepoch()-?').run(31 * 86400); assert.strictEqual(t.app.purgeTrash(), 1); assert.ok(!fs.existsSync(path.join(t.app.dataDir, 'uploads', up.id))); assert.strictEqual((await a('GET', '/api/files?trash=1')).body.length, 0);
  } finally { t.close(); }
});

test('zip via API: preview without extracting, extract folder, multi-file zip download, auto-extract toggle', async () => {
  const t = await boot(); try {
    const a = await t.mkUser('a@test.local'), z = rawZip([{ name: 'docs/a.txt', data: Buffer.from('AAA') }, { name: 'b.txt', data: Buffer.from('BBB') }, { name: 'evil.exe', data: Buffer.from('MZ') }]);
    const up = await upload(a, 'pack.zip', z); assert.strictEqual(up.status, 200); assert.strictEqual(up.body.extracted, undefined);
    const pv = (await a('GET', `/api/files/${up.id}/zip-preview`)).body; assert.strictEqual(pv.total, 3); assert.ok(!fs.existsSync(path.join(t.app.dataDir, 'uploads', up.id, 'extracted')));
    const ex = (await a('POST', `/api/files/${up.id}/extract`)).body; assert.strictEqual(ex.files, 2); assert.strictEqual(ex.skipped[0].reason, 'blocked file type');
    assert.deepStrictEqual((await a('GET', `/api/files/${up.id}/folder`)).body.files.map(f => f.name).sort(), ['b.txt', 'docs/a.txt']);
    const txt = await upload(a, 'n.txt', Buffer.from('hello')); const r = await a('GET', `/api/files/zip?ids=${txt.id}&folders=${up.id}`); assert.strictEqual(r.status, 200);
    const out = path.join(tmp(), 'dl.zip'); const login = await fetch(t.base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'a@test.local', password: 'Passw0rdPassw0rd' }) });
    const dz = await fetch(t.base + `/api/files/zip?ids=${txt.id}&folders=${up.id}`, { headers: { cookie: login.headers.getSetCookie().map(c => c.split(';')[0]).join('; ') } }); fs.writeFileSync(out, Buffer.from(await dz.arrayBuffer()));
    assert.deepStrictEqual(Z.listZip(out).map(e => e.name).sort(), ['n.txt', 'pack/b.txt', 'pack/docs/a.txt']); try { execFileSync('unzip', ['-tqq', out], { stdio: 'pipe' }); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    assert.strictEqual((await a('GET', `/api/files/zip?ids=${'0'.repeat(32)}`)).status, 404);
    t.app.S.set('files.auto_extract_zip', true); const up2 = await upload(a, 'pack2.zip', z); assert.strictEqual(up2.body.extracted.files, 2);
  } finally { t.close(); }
});

test('versioning keeps the last N; trash can be disabled', async () => {
  const t = await boot(); try {
    t.app.S.set('files.versioning_enabled', true); t.app.S.set('files.versions_keep', 2); const a = await t.mkUser('a@test.local'); const ids = [];
    for (let i = 0; i < 4; i++) ids.push((await upload(a, 'doc.txt', Buffer.from('v' + i))).id);
    const v = (await a('GET', `/api/files/${ids[3]}/versions`)).body; assert.strictEqual(v.length, 2); assert.deepStrictEqual(v.map(x => x.current), [true, false]);
    assert.strictEqual((await a('GET', '/api/files')).body.length, 1); assert.ok(!fs.existsSync(path.join(t.app.dataDir, 'uploads', ids[0])));
    assert.strictEqual((await a('POST', `/api/files/${ids[2]}/make-current`)).status, 200); assert.strictEqual((await a('GET', '/api/files')).body[0].id, ids[2]);
    t.app.S.set('files.trash_enabled', false); assert.strictEqual((await a('DELETE', `/api/files/${ids[2]}`)).body.purged, true);
  } finally { t.close(); }
});

test('antivirus adapter: off by default; clean/infected/unavailable (fail-closed and fail-open)', async () => {
  const t = await boot(); try {
    const a = await t.mkUser('a@test.local'); assert.strictEqual((await upload(a, 'a.txt', Buffer.from('x'))).body.sha256.length, 64);
    const isWin = process.platform === 'win32';
    const d = tmp(), fake = (code) => {
      const f = path.join(d, `av${code}.${isWin ? 'cmd' : 'sh'}`);
      fs.writeFileSync(f, isWin ? `@echo off\r\necho %2: FOUND\r\nexit /b ${code}\r\n` : `#!/bin/sh\necho "$2: FOUND"\nexit ${code}\n`, { mode: 0o755 });
      return f;
    };
    t.app.S.set('av.enabled', true); t.app.S.set('av.bin', fake(0)); assert.strictEqual((await upload(a, 'b.txt', Buffer.from('x'))).status, 200);
    t.app.S.set('av.bin', fake(1)); const bad = await upload(a, 'c.txt', Buffer.from('x')); assert.strictEqual(bad.status, 422); assert.match(bad.body.error, /malware/); assert.ok(!fs.existsSync(path.join(t.app.dataDir, 'uploads', bad.id)));
    t.app.S.set('av.bin', '/nonexistent/clamscan'); assert.strictEqual((await upload(a, 'd.txt', Buffer.from('x'))).status, 422);
    t.app.S.set('av.fail_closed', false); assert.strictEqual((await upload(a, 'e.txt', Buffer.from('x'))).status, 200);
  } finally { t.close(); }
});

test('storage: health (write probe, broken link), per-drive usage, secondary path, blocked when disk full', async () => {
  const d = tmp(); fs.mkdirSync(path.join(d, 'real')); fs.symlinkSync(path.join(d, 'real'), path.join(d, 'link'), 'dir');
  assert.strictEqual(St.health(path.join(d, 'link')).ok, true); assert.strictEqual(St.health(path.join(d, 'link')).isLink, true);
  fs.rmSync(path.join(d, 'real'), { recursive: true }); const h = St.health(path.join(d, 'link')); assert.strictEqual(h.ok, false); assert.match(h.problems.join(), /link target missing/);
  assert.strictEqual(St.health(path.join(d, 'nope')).ok, false);
  const t = await boot(); try {
    const a = await t.mkUser('a@test.local'), sec = tmp(); t.app.S.set('storage.secondary_path', sec); t.app.S.set('storage.use_secondary', true);
    const up = await upload(a, 'p.txt', Buffer.from('hi')); assert.ok(fs.existsSync(path.join(sec, 'uploads', up.id, 'p.txt'))); assert.strictEqual((await a('GET', `/api/files/${up.id}/download`)).status, 200);
    const adm = t.client(); await adm.login('root@test.local', 'Sup3rSecretPass'); const s = (await adm('GET', '/api/admin/storage')).body; assert.deepStrictEqual(s.locations.map(x => x.role), ['primary', 'secondary']); assert.strictEqual(s.locations[1].usage.files, 1); assert.strictEqual((await adm('GET', '/api/admin/storage/health')).body.ok, true);
    t.app.S.set('storage.block_free_percent', 101); assert.strictEqual((await a('POST', '/api/uploads', { filename: 'q.txt', size: 3 })).status, 507);
  } finally { t.close(); }
});

test('storage migration: background job with progress, SHA-256 verified; failure rolls back and leaves source untouched', async () => {
  const t = await boot(); try {
    const a = await t.mkUser('a@test.local'), up = await upload(a, 'm.txt', Buffer.from('migrate me')), adm = t.client(); await adm.login('root@test.local', 'Sup3rSecretPass');
    assert.strictEqual((await a('POST', '/api/admin/storage/migrate', { target: tmp() })).status, 403);
    const dst = tmp(), r = await adm('POST', '/api/admin/storage/migrate', { target: dst }); assert.strictEqual(r.status, 202);
    let j; for (let i = 0; i < 50; i++) { j = (await adm('GET', `/api/admin/storage/migrate/${r.body.id}`)).body; if (j.state !== 'running') break; await new Promise(r => setTimeout(r, 50)); }
    assert.strictEqual(j.state, 'done'); assert.strictEqual(j.report.verified, true); assert.strictEqual(j.total, 1); assert.ok(fs.lstatSync(path.join(t.app.dataDir, 'uploads')).isSymbolicLink());
    assert.strictEqual((await a('GET', `/api/files/${up.id}/download`)).status, 200); assert.strictEqual((await adm('GET', '/api/admin/storage/health')).body.ok, true); // file still reachable through the link
  } finally { t.close(); }
  const src = tmp(), dst = path.join(tmp(), 'newdrive'); fs.writeFileSync(path.join(src, 'f.bin'), 'data'); await assert.rejects(St.migrate(src, dst, { onProgress: (n, tot, rel, x) => { if (x.phase === 'verify') throw new Error('boom'); } }), /boom/);
  assert.ok(!fs.existsSync(dst), 'partial copy removed'); assert.strictEqual(fs.readFileSync(path.join(src, 'f.bin'), 'utf8'), 'data'); assert.ok(!fs.lstatSync(src).isSymbolicLink());
});