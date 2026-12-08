const test = require('node:test'), assert = require('node:assert'), crypto = require('crypto'); const F = require('../server/lib/files'); const { boot } = require('./helpers');
const GiB = 1024 ** 3, CH = 8 * 1024 * 1024;
test('size limit follows the admin setting: exact boundary accepted, +1 byte rejected, only a 1 TiB sanity ceiling remains', () => {
  assert.strictEqual(F.validateInit({ size: GiB, chunkSize: CH, maxBytes: GiB }), null);
  assert.match(F.validateInit({ size: GiB + 1, chunkSize: CH, maxBytes: GiB }), /exceeds/);
  assert.strictEqual(F.validateInit({ size: 20 * GiB, chunkSize: CH, maxBytes: 50 * GiB }), null, 'admin can allow far more than 1 GiB');
  assert.match(F.validateInit({ size: 1024 * GiB + 1, chunkSize: CH, maxBytes: 5000 * GiB }), /exceeds/, '1 TiB sanity ceiling');
  assert.ok(F.validateInit({ size: 0, chunkSize: CH, maxBytes: GiB }) && F.validateInit({ size: 1.5, chunkSize: CH, maxBytes: GiB }));
});
test('chunk math: counts and last-chunk length at boundaries', () => {
  assert.strictEqual(F.chunkCount(GiB, CH), 128); assert.strictEqual(F.expectedChunkLength(GiB, CH, 127), CH);
  assert.strictEqual(F.chunkCount(GiB - 1, CH), 128); assert.strictEqual(F.expectedChunkLength(GiB - 1, CH, 127), CH - 1);
  assert.strictEqual(F.expectedChunkLength(CH + 1, CH, 1), 1); assert.strictEqual(F.expectedChunkLength(CH, CH, 1), -1); assert.strictEqual(F.expectedChunkLength(CH, CH, -1), -1);
});
test('filename sanitising and path traversal', () => {
  assert.strictEqual(F.sanitizeFilename('../../etc/passwd'), 'passwd'); assert.strictEqual(F.sanitizeFilename('..\\..\\win.ini'), 'win.ini'); assert.ok(!F.sanitizeFilename('.htaccess').startsWith('.'));
  assert.throws(() => F.safeJoin('/data/uploads', '..', 'x')); assert.doesNotThrow(() => F.safeJoin('/data/uploads', 'a', 'b.png'));
  assert.ok(F.hasDoubleExtension('a.php.png') && !F.hasDoubleExtension('holiday.photo.png'));
});
test('magic bytes: real vs spoofed', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]);
  assert.ok(F.verifyMagic('a.png', png).ok); assert.ok(!F.verifyMagic('a.jpg', png).ok); assert.ok(!F.verifyMagic('a.png', Buffer.from('<?php echo 1;')).ok);
  assert.ok(F.verifyMagic('n.txt', Buffer.from('hello')).ok); assert.ok(!F.verifyMagic('n.txt', Buffer.from([0, 1, 2, 3])).ok); assert.ok(!F.verifyMagic('a.exe', Buffer.from('MZ')).ok);
});
test('end-to-end chunked upload over HTTP: resume, bad chunk, assemble, spoof rejection, cancel', async () => {
  const t = await boot(); try {
    t.app.S.set('upload.chunk_bytes', 65536); const c = await t.mkUser('u1@test.local');
    const data = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(65536 + 1000)]);
    const init = await c('POST', '/api/uploads', { filename: '../../pic.png', size: data.length }); assert.strictEqual(init.status, 201); assert.strictEqual(init.body.chunks, 2);
    const id = init.body.id;
    assert.strictEqual((await c('PUT', `/api/uploads/${id}/chunks/0`, data.subarray(0, 100))).status, 400);       // wrong length
    assert.strictEqual((await c('PUT', `/api/uploads/${id}/chunks/5`, data.subarray(0, 65536))).status, 400);     // out of range
    assert.strictEqual((await c('PUT', `/api/uploads/${id}/chunks/0`, data.subarray(0, 65536), { 'x-chunk-sha256': 'bad' })).status, 422);
    assert.strictEqual((await c('PUT', `/api/uploads/${id}/chunks/0`, data.subarray(0, 65536))).status, 200);
    assert.deepStrictEqual((await c('GET', `/api/uploads/${id}`)).body.received, [0]);                           // resume info
    assert.strictEqual((await c('POST', `/api/uploads/${id}/complete`)).status, 409);                            // chunk 1 missing
    assert.strictEqual((await c('PUT', `/api/uploads/${id}/chunks/1`, data.subarray(65536))).status, 200);
    const done = await c('POST', `/api/uploads/${id}/complete`); assert.strictEqual(done.status, 200);
    assert.strictEqual(done.body.sha256, crypto.createHash('sha256').update(data).digest('hex'));
    const sp2 = await c('POST', '/api/uploads', { filename: 'evil.png', size: 23 }); await c('PUT', `/api/uploads/${sp2.body.id}/chunks/0`, Buffer.from('<?php system($_GET[0]);'));
    assert.strictEqual((await c('POST', `/api/uploads/${sp2.body.id}/complete`)).status, 415);
    assert.strictEqual((await c('POST', '/api/uploads', { filename: 'big.png', size: 1024 ** 3 + 1 })).status, 413);
    assert.strictEqual((await c('POST', '/api/uploads', { filename: 'x.exe', size: 10 })).status, 415);
    assert.strictEqual((await c('DELETE', `/api/uploads/${id}`)).status, 200);
    const other = await t.mkUser('u2@test.local'); assert.strictEqual((await other('GET', `/api/uploads/${id}`)).status, 404); // isolation
  } finally { t.close(); }
});
