const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), os = require('os'), path = require('path'); const St = require('../server/lib/storage');
function fixture() { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-')), src = path.join(root, 'uploads'); fs.mkdirSync(path.join(src, 'a/b'), { recursive: true }); fs.writeFileSync(path.join(src, 'x.bin'), Buffer.alloc(300000, 7)); fs.writeFileSync(path.join(src, 'a/b/y.txt'), 'hello'); return { root, src, dst: path.join(root, 'drive2', 'uploads') }; }
test('migration copies, verifies SHA-256, swaps in a link, keeps backup', async () => {
  const f = fixture(), before = await St.manifest(f.src), rep = await St.migrate(f.src, f.dst);
  assert.strictEqual(rep.files, 2); assert.ok(rep.verified); assert.deepStrictEqual(await St.manifest(f.dst), before);
  assert.ok(fs.lstatSync(f.src).isSymbolicLink()); assert.strictEqual(fs.readFileSync(path.join(f.src, 'a/b/y.txt'), 'utf8'), 'hello'); assert.ok(fs.existsSync(rep.backup));
});
test('verify detects a single flipped byte', async () => {
  const f = fixture(), man = await St.manifest(f.src); fs.cpSync(f.src, f.dst, { recursive: true }); assert.deepStrictEqual(await St.verify(man, f.dst), []);
  const p = path.join(f.dst, 'x.bin'), b = fs.readFileSync(p); b[1000] ^= 0xff; fs.writeFileSync(p, b); assert.deepStrictEqual(await St.verify(man, f.dst), ['x.bin']);
  fs.rmSync(path.join(f.dst, 'a/b/y.txt')); assert.deepStrictEqual((await St.verify(man, f.dst)).sort(), ['a/b/y.txt', 'x.bin']);
});
test('refuses destination inside source; disk warning levels', async () => {
  const f = fixture(); await assert.rejects(St.migrate(f.src, path.join(f.src, 'inner')), /inside source/);
  const d = St.diskWarning(f.root, 101, 0); assert.strictEqual(d.level, 'warn'); assert.strictEqual(St.diskWarning(f.root, 0, 101).level, 'block'); assert.strictEqual(St.diskWarning(f.root, 0, 0).level, 'ok');
});
