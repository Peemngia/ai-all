const test = require('node:test'), assert = require('node:assert'), crypto = require('crypto'), fs = require('fs'); const SS = require('../server/lib/secure-store'); const D = require('../server/lib/donate'); const { boot } = require('./helpers');
const key = crypto.randomBytes(32), PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(500)]);
test('AES-256-GCM round trip; ciphertext differs per call (random IV) and hides plaintext', () => {
  const a = SS.encrypt(PNG, key), b = SS.encrypt(PNG, key); assert.ok(!a.equals(b) && !a.includes(PNG.subarray(8, 40))); assert.ok(SS.decrypt(a, key).equals(PNG));
});
test('tamper, wrong key and wrong AAD all fail', () => {
  const blob = SS.encrypt(PNG, key, 'id1'); const bad = Buffer.from(blob); bad[bad.length - 1] ^= 1;
  assert.throws(() => SS.decrypt(bad, key, 'id1')); assert.throws(() => SS.decrypt(blob, crypto.randomBytes(32), 'id1')); assert.throws(() => SS.decrypt(blob, key, 'id2')); assert.throws(() => SS.decrypt(Buffer.from('nope'), key));
});
test('slip pipeline: encrypted at rest, dedupe, idempotency, magic check, idempotent review, expiry purge, redacted card', async () => {
  const t = await boot(); try {
    const u = await t.mkUser('d@test.local'), uid = t.app.db.prepare("SELECT id FROM users WHERE email='d@test.local'").get().id;
    const post = (buf, q = 'amount=100&filename=s.png', h = {}) => u('POST', `/api/donations/slip?${q}`, buf, h);
    const r1 = await post(PNG, undefined, { 'x-idempotency-key': 'k1' }); assert.strictEqual(r1.status, 201);
    const row = t.app.db.prepare('SELECT * FROM donations WHERE id=?').get(r1.body.id); const onDisk = fs.readFileSync(row.slip_path);
    assert.ok(!onDisk.includes(PNG.subarray(8, 40)), 'plaintext must not be on disk'); assert.ok(D.readSlip(row, t.app.key, t.app.S).equals(PNG));
    assert.ok(!row.public_card.includes('s.png') && row.public_card.includes('100'), 'public card is redacted');
    const replay = await post(PNG, undefined, { 'x-idempotency-key': 'k1' }); assert.strictEqual(replay.body.replay, true); assert.strictEqual(t.app.db.prepare('SELECT COUNT(*) n FROM donations').get().n, 1);
    assert.strictEqual((await post(PNG)).status, 409);                                                               // same bytes, new key => duplicate
    assert.strictEqual((await post(Buffer.from('<?php evil ?>'), 'amount=50&filename=x.png')).status, 415);          // spoofed content
    assert.strictEqual((await post(Buffer.alloc(5 * 1024 * 1024 + 10, 1), 'amount=50&filename=x.png')).status, 413); // too big
    assert.strictEqual((await post(Buffer.concat([PNG, Buffer.from('a')]), 'amount=0&filename=x.png')).status, 400);
    assert.deepStrictEqual(D.review(t.app.db, [r1.body.id, r1.body.id], 1, true), { changed: 1, skipped: 1 });        // idempotent
    assert.deepStrictEqual(D.review(t.app.db, [r1.body.id], 1, false), { changed: 0, skipped: 1 });                   // cannot flip afterwards
    t.app.db.prepare('UPDATE donations SET expires_at=1 WHERE id=?').run(r1.body.id); assert.strictEqual(D.purgeExpired(t.app.db), 1); assert.ok(!fs.existsSync(row.slip_path));
    assert.strictEqual(t.app.db.prepare('SELECT status FROM donations WHERE id=?').get(r1.body.id).status, 'approved');
    assert.strictEqual((await u('GET', `/api/admin/donations/${r1.body.id}/slip`)).status, 403);                      // normal user cannot read originals
  } finally { t.close(); }
});
