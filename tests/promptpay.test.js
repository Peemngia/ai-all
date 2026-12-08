const test = require('node:test'), assert = require('node:assert'); const P = require('../server/lib/promptpay');
test('CRC16/CCITT-FALSE standard check value', () => assert.strictEqual(P.crc16('123456789'), '29B1'));
test('payload is well-formed and CRC verifies', () => {
  const p = P.payload('0812345678', 100);
  assert.ok(p.startsWith('000201010212') && p.includes('A000000677010111') && p.includes('01130066812345678') && p.includes('5406100.00') && p.includes('5802TH') && p.includes('5303764'));
  assert.ok(P.verify(p)); assert.strictEqual(p.slice(-8, -4), '6304');
});
test('static payload (no amount) uses initiation 11', () => assert.ok(P.payload('0812345678').startsWith('000201010211')));
test('national id uses tag 02; tampering breaks CRC', () => {
  const p = P.payload('1234567890123', 50.5); assert.ok(p.includes('02131234567890123') && p.includes('540550.50') && P.verify(p));
  assert.ok(!P.verify(p.replace('50.50', '51.50')));
});
test('rejects invalid ids', () => { for (const bad of ['123', 'abcdefghij', '']) assert.throws(() => P.payload(bad)); });
