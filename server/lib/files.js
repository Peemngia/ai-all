// Upload primitives: chunk math, filename safety, magic-byte sniffing, assembly.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const HARD_MAX_BYTES = 1024 ** 4; // 1 TiB: only a sanity ceiling; the real limit is Admin -> Uploads (upload.max_bytes)
function chunkCount(size, chunkSize) { return Math.ceil(size / chunkSize); }
function expectedChunkLength(size, chunkSize, index) {
  const n = chunkCount(size, chunkSize);
  if (!Number.isInteger(index) || index < 0 || index >= n) return -1;
  return index === n - 1 ? size - chunkSize * (n - 1) : chunkSize;
}
function validateInit({ size, chunkSize, maxBytes }) {
  const cap = Math.min(maxBytes, HARD_MAX_BYTES);
  if (!Number.isInteger(size) || size <= 0) return 'size must be a positive integer';
  if (size > cap) return `file exceeds limit of ${cap} bytes`;
  if (chunkSize < 64 * 1024 || chunkSize > 64 * 1024 * 1024) return 'bad chunk size';
  return null;
}
function sanitizeFilename(name, maxLen = 120) {
  let n = path.basename(String(name).replace(/\\/g, '/')).normalize('NFC');
  n = n.replace(/[\u0000-\u001f<>:"|?*\u202e]/g, '_').replace(/^\.+/, '_').trim();
  if (!n) n = 'file';
  const ext = path.extname(n); if (n.length > maxLen) n = n.slice(0, maxLen - ext.length) + ext;
  return n;
}
function hasDoubleExtension(name) { return /\.(?:php|exe|sh|bat|cmd|js|html?|svg)\.[a-z0-9]{1,5}$/i.test(name); }
const isId = s => typeof s === 'string' && /^[a-f0-9]{32}$/.test(s);
const newId = () => crypto.randomBytes(16).toString('hex');
// Resolve inside root, rejecting traversal.
function safeJoin(root, ...parts) {
  const base = path.resolve(root), p = path.resolve(base, ...parts);
  if (p !== base && !p.startsWith(base + path.sep)) throw new Error('path traversal blocked');
  return p;
}
const SIGS = [
  ['png', b => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ['jpg', b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ['gif', b => /^GIF8[79]a/.test(b.subarray(0, 6).toString('latin1'))],
  ['webp', b => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP'],
  ['pdf', b => b.subarray(0, 5).toString('latin1') === '%PDF-'],
  ['zip', b => b[0] === 0x50 && b[1] === 0x4b && (b[2] === 3 || b[2] === 5)],
  ['mp4', b => b.subarray(4, 8).toString('latin1') === 'ftyp'],
  ['webm', b => b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3],
  ['mp3', b => b.subarray(0, 3).toString('latin1') === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)],
];
const EXT_KIND = { png: 'png', jpg: 'jpg', jpeg: 'jpg', gif: 'gif', webp: 'webp', pdf: 'pdf', zip: 'zip', docx: 'zip', xlsx: 'zip', pptx: 'zip', docm: 'zip', xlsm: 'zip', pptm: 'zip', odt: 'zip', ods: 'zip', odp: 'zip', epub: 'zip', jar: 'zip', apk: 'zip', whl: 'zip', mp4: 'mp4', webm: 'webm', mp3: 'mp3', txt: 'text', md: 'text', csv: 'text', srt: 'text', vtt: 'text' };
function sniff(head) { for (const [k, f] of SIGS) if (f(head)) return k; return head.includes(0) ? null : 'text'; }
// Known extensions are still checked against their real content (spoof protection). Unknown ones pass only when the admin allows every extension.
function verifyMagic(filename, head, allowUnknown = false) {
  const ext = path.extname(filename).slice(1).toLowerCase(), want = EXT_KIND[ext];
  if (!want) return allowUnknown ? { ok: true, kind: 'unknown' } : { ok: false, reason: 'extension not recognised' };
  const got = sniff(head);
  return got === want ? { ok: true, kind: got } : { ok: false, reason: `content (${got || 'binary'}) does not match .${ext}` };
}
async function readHead(file, n = 4096) { const fh = await fs.promises.open(file, 'r'); try { const b = Buffer.alloc(n); const { bytesRead } = await fh.read(b, 0, n, 0); return b.subarray(0, bytesRead); } finally { await fh.close(); } }
// Concatenate chunk files in order into dest, returning sha256. Streams: constant memory.
async function assemble(chunkDir, count, dest) {
  const h = crypto.createHash('sha256'); const out = fs.createWriteStream(dest, { flags: 'wx', mode: 0o640 });
  try {
    for (let i = 0; i < count; i++) {
      await new Promise((res, rej) => { const r = fs.createReadStream(path.join(chunkDir, `${i}.part`)); r.on('data', d => { h.update(d); if (!out.write(d)) { r.pause(); out.once('drain', () => r.resume()); } }); r.on('end', res); r.on('error', rej); });
    }
    await new Promise((res, rej) => { out.end(); out.on('finish', res); out.on('error', rej); });
  } catch (e) { out.destroy(); await fs.promises.rm(dest, { force: true }); throw e; }
  return h.digest('hex');
}
module.exports = { EXT_KIND, HARD_MAX_BYTES, chunkCount, expectedChunkLength, validateInit, sanitizeFilename, hasDoubleExtension, isId, newId, safeJoin, sniff, verifyMagic, readHead, assemble };
