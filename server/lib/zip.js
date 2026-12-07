// Dependency-free ZIP reader/writer (node:zlib only). No ZIP64: archives and members must be < 4 GiB (uploads are capped at 1 GiB).
// Reader: list without extracting, safe extraction (zip-slip, zip-bomb, CRC checks). Writer: streaming, constant memory.
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const LIMIT = 0xFFFFFFFE;
const err = (m, status = 422) => Object.assign(new Error(m), { status });

// ---- name safety --------------------------------------------------------------------------------
// Returns a clean relative POSIX path, or null if the entry must be skipped (absolute, traversal, drive letter, NUL, backslash tricks).
function safeEntryName(raw) {
  if (typeof raw !== 'string' || !raw || raw.includes('\0')) return null;
  const n = raw.replace(/\\/g, '/');
  if (n.startsWith('/') || /^[a-zA-Z]:/.test(n)) return null;
  const parts = n.split('/').filter(p => p && p !== '.');
  if (!parts.length || parts.includes('..')) return null;
  if (parts.some(p => /[<>:"|?*\u0000-\u001f‮]/.test(p) || /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(p))) return null; // Windows-hostile names
  return parts.join('/');
}

// ---- reader -------------------------------------------------------------------------------------
function readCentral(fd, size, maxEntries) {
  const tail = Buffer.alloc(Math.min(size, 65557)); fs.readSync(fd, tail, 0, tail.length, size - tail.length);
  let i = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])); if (i < 0) throw err('not a zip archive (no end record)');
  const total = tail.readUInt16LE(i + 10), cdSize = tail.readUInt32LE(i + 12), cdOff = tail.readUInt32LE(i + 16);
  if (total === 0xFFFF || cdSize === 0xFFFFFFFF || cdOff === 0xFFFFFFFF) throw err('ZIP64 archives are not supported');
  if (total > maxEntries) throw err(`archive has too many entries (${total} > ${maxEntries})`);
  if (cdOff + cdSize > size) throw err('corrupt zip directory');
  const cd = Buffer.alloc(cdSize); fs.readSync(fd, cd, 0, cdSize, cdOff);
  const out = []; let p = 0;
  for (let n = 0; n < total; n++) {
    if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) throw err('corrupt zip directory');
    const flags = cd.readUInt16LE(p + 8), method = cd.readUInt16LE(p + 10), crc = cd.readUInt32LE(p + 16), csize = cd.readUInt32LE(p + 20), usize = cd.readUInt32LE(p + 24);
    const nl = cd.readUInt16LE(p + 28), el = cd.readUInt16LE(p + 30), cl = cd.readUInt16LE(p + 32), off = cd.readUInt32LE(p + 42), attr = cd.readUInt32LE(p + 38);
    const name = cd.subarray(p + 46, p + 46 + nl).toString(flags & 0x800 ? 'utf8' : 'latin1');
    out.push({ name, isDir: name.endsWith('/'), method, flags, crc, csize, size: usize, offset: off, symlink: ((attr >>> 16) & 0o170000) === 0o120000 });
    p += 46 + nl + el + cl;
  }
  return out;
}
// Preview: names and sizes only, nothing is written to disk.
function listZip(file, { maxEntries = 10000 } = {}) {
  const fd = fs.openSync(file, 'r'); try {
    const st = fs.fstatSync(fd); if (st.size < 22) throw err('not a zip archive');
    return readCentral(fd, st.size, maxEntries).map(e => ({ name: e.name, size: e.size, compressed: e.csize, dir: e.isDir, encrypted: !!(e.flags & 1), safe: !!safeEntryName(e.name) }));
  } finally { fs.closeSync(fd); }
}
// Safe extraction. Skips (and reports) unsafe/blocked entries instead of failing the whole archive.
// Limits protect against zip bombs: declared AND actual sizes are enforced while inflating.
async function extractZip(file, destDir, { maxEntries = 10000, maxTotalBytes = 2 * 1024 ** 3, maxRatio = 200, blockedExt = [] } = {}) {
  const fd = fs.openSync(file, 'r'), st = fs.fstatSync(fd), report = { files: 0, bytes: 0, skipped: [] };
  try {
    const entries = readCentral(fd, st.size, maxEntries); const root = path.resolve(destDir); fs.mkdirSync(root, { recursive: true });
    const declared = entries.reduce((a, e) => a + e.size, 0);
    if (declared > maxTotalBytes) throw err('archive expands beyond the allowed size');
    if (st.size > 0 && declared / st.size > maxRatio && declared > 10 * 1024 ** 2) throw err('suspicious compression ratio (zip bomb?)');
    for (const e of entries) {
      const rel = safeEntryName(e.name), skip = why => report.skipped.push({ name: e.name, reason: why });
      if (e.isDir) { if (rel) fs.mkdirSync(path.join(root, rel), { recursive: true }); continue; }
      if (!rel) { skip('unsafe path'); continue; } if (e.flags & 1) { skip('encrypted'); continue; } if (e.symlink) { skip('symlink'); continue; }
      if (e.method !== 0 && e.method !== 8) { skip('unsupported method'); continue; }
      if (blockedExt.includes(path.extname(rel).slice(1).toLowerCase())) { skip('blocked file type'); continue; }
      const dest = path.resolve(root, rel); if (!dest.startsWith(root + path.sep)) { skip('unsafe path'); continue; }
      const lh = Buffer.alloc(30); fs.readSync(fd, lh, 0, 30, e.offset); if (lh.readUInt32LE(0) !== 0x04034b50) throw err('corrupt local header');
      const start = e.offset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28); if (start + e.csize > st.size) throw err('corrupt zip member');
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      let n = 0, crc = 0;
      await new Promise((res, rej) => {
        const src = e.csize ? fs.createReadStream(file, { start, end: start + e.csize - 1, fd: undefined }) : null, out = fs.createWriteStream(dest, { flags: 'wx', mode: 0o640 });
        const fail = ex => { out.destroy(); if (src) src.destroy(); fs.rmSync(dest, { force: true }); rej(ex); };
        const guard = new (require('stream').Transform)({ transform(chunk, _, cb) { n += chunk.length; if (n > e.size || report.bytes + n > maxTotalBytes) return cb(err('member exceeds its declared size (zip bomb?)')); crc = zlib.crc32(chunk, crc); cb(null, chunk); } });
        out.on('error', fail); guard.on('error', fail); out.on('finish', () => { if (n !== e.size || (crc >>> 0) !== e.crc) return fail(err(`corrupt member: ${rel}`)); res(); });
        if (!src) return out.end(); src.on('error', fail);
        const pipeline = e.method === 8 ? src.pipe(zlib.createInflateRaw()).on('error', fail) : src; pipeline.pipe(guard).pipe(out);
      });
      report.files++; report.bytes += n;
    }
    return report;
  } finally { fs.closeSync(fd); }
}

// ---- writer -------------------------------------------------------------------------------------
function dosTime(d) { return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() }; }
const write = (out, buf) => new Promise((res, rej) => out.write(buf, e => e ? rej(e) : res()));
// entries: [{ name: 'dir/a.txt', file: '/abs/path' }]. out: any Writable (e.g. the HTTP response). Streams each file through deflate.
async function writeZip(entries, out) {
  const central = []; let offset = 0;
  for (const en of entries) {
    const name = safeEntryName(en.name); if (!name) continue;
    const st = fs.statSync(en.file); if (st.size > LIMIT) throw err('file too large for zip');
    const nb = Buffer.from(name, 'utf8'), { time, date } = dosTime(st.mtime), lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0808, 6); lh.writeUInt16LE(8, 8); lh.writeUInt16LE(time, 10); lh.writeUInt16LE(date, 12); lh.writeUInt16LE(nb.length, 26);
    await write(out, lh); await write(out, nb); const hdrStart = offset; offset += 30 + nb.length;
    let crc = 0, usize = 0, csize = 0;
    await new Promise((res, rej) => {
      const rs = fs.createReadStream(en.file), df = zlib.createDeflateRaw({ level: 6 });
      rs.on('data', c => { crc = zlib.crc32(c, crc); usize += c.length; }); rs.on('error', rej); df.on('error', rej);
      df.on('data', c => { csize += c.length; if (!out.write(c)) { df.pause(); out.once('drain', () => df.resume()); } }); df.on('end', res); rs.pipe(df);
    });
    offset += csize; const dd = Buffer.alloc(16); dd.writeUInt32LE(0x08074b50, 0); dd.writeUInt32LE(crc >>> 0, 4); dd.writeUInt32LE(csize, 8); dd.writeUInt32LE(usize, 12); await write(out, dd); offset += 16;
    if (offset > LIMIT) throw err('zip too large (no ZIP64)');
    central.push({ nb, crc: crc >>> 0, csize, usize, time, date, off: hdrStart });
  }
  const cdStart = offset; let cdSize = 0;
  for (const c of central) {
    const h = Buffer.alloc(46); h.writeUInt32LE(0x02014b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(20, 6); h.writeUInt16LE(0x0808, 8); h.writeUInt16LE(8, 10); h.writeUInt16LE(c.time, 12); h.writeUInt16LE(c.date, 14);
    h.writeUInt32LE(c.crc, 16); h.writeUInt32LE(c.csize, 20); h.writeUInt32LE(c.usize, 24); h.writeUInt16LE(c.nb.length, 28); h.writeUInt32LE(c.off, 42);
    await write(out, h); await write(out, c.nb); cdSize += 46 + c.nb.length;
  }
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length, 8); end.writeUInt16LE(central.length, 10); end.writeUInt32LE(cdSize, 12); end.writeUInt32LE(cdStart, 16);
  await write(out, end); return central.length;
}
// Reads ONE member into memory (for Office documents / previews). Size is capped while inflating, so a bomb cannot exhaust memory.
function readEntries(file, { maxEntries = 10000 } = {}) { const fd = fs.openSync(file, 'r'); try { const st = fs.fstatSync(fd); if (st.size < 22) throw err('not a zip archive'); return readCentral(fd, st.size, maxEntries); } finally { fs.closeSync(fd); } }
function readMember(file, e, { maxBytes = 30 * 1024 ** 2 } = {}) {
  if (e.flags & 1) throw err('encrypted member'); if (e.method !== 0 && e.method !== 8) throw err('unsupported compression'); if (e.size > maxBytes || e.csize > maxBytes) throw err('member too large');
  const fd = fs.openSync(file, 'r'); try { const lh = Buffer.alloc(30); fs.readSync(fd, lh, 0, 30, e.offset); if (lh.readUInt32LE(0) !== 0x04034b50) throw err('corrupt local header');
    const start = e.offset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28), raw = Buffer.alloc(e.csize); fs.readSync(fd, raw, 0, e.csize, start);
    return e.method === 0 ? raw : zlib.inflateRawSync(raw, { maxOutputLength: maxBytes }); } finally { fs.closeSync(fd); }
}
module.exports = { safeEntryName, listZip, extractZip, writeZip, readEntries, readMember };
