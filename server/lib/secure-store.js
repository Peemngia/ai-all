// AES-256-GCM file encryption for payment slips. Format: "SLP1" | iv(12) | tag(16) | ciphertext
const crypto = require('crypto'), fs = require('fs'), path = require('path');
const MAGIC = Buffer.from('SLP1');
function loadKey(file) {
  if (process.env.SLIP_KEY_HEX) { const k = Buffer.from(process.env.SLIP_KEY_HEX, 'hex'); if (k.length !== 32) throw new Error('SLIP_KEY_HEX must be 32 bytes'); return k; }
  if (process.env.APP_SECRET) return crypto.createHash('sha256').update('freeai-master:' + process.env.APP_SECRET).digest(); // any long random string (e.g. Render generateValue): same key on every restart
  if (!fs.existsSync(file)) { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 }); }
  const k = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex'); if (k.length !== 32) throw new Error('bad key file'); return k;
}
function encrypt(plain, key, aad = '') {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), ct]);
}
function decrypt(blob, key, aad = '') {
  if (blob.length < 32 || !blob.subarray(0, 4).equals(MAGIC)) throw new Error('not an encrypted slip');
  const d = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(4, 16));
  d.setAuthTag(blob.subarray(16, 32)); if (aad) d.setAAD(Buffer.from(aad));
  return Buffer.concat([d.update(blob.subarray(32)), d.final()]); // throws on tamper / wrong key / wrong aad
}
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
module.exports = { loadKey, encrypt, decrypt, sha256 };
