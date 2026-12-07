// Storage migration with SHA-256 verification and symlink/junction fallback.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
function* walk(dir, rel = '') { for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) { const r = path.join(rel, e.name); if (e.isDirectory()) yield* walk(dir, r); else if (e.isFile()) yield r; } }
function hashFile(f) { return new Promise((res, rej) => { const h = crypto.createHash('sha256'); fs.createReadStream(f).on('data', d => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej); }); }
async function manifest(dir) { const m = {}; for (const r of walk(dir)) m[r.split(path.sep).join('/')] = await hashFile(path.join(dir, r)); return m; }
async function verify(srcMan, dstDir) {
  const bad = []; for (const [rel, h] of Object.entries(srcMan)) { const p = path.join(dstDir, rel); if (!fs.existsSync(p) || await hashFile(p) !== h) bad.push(rel); } return bad;
}
function diskInfo(p) { const s = fs.statfsSync(p); const total = s.blocks * s.bsize, free = s.bavail * s.bsize; return { total, free, freePercent: total ? +(free / total * 100).toFixed(2) : 0 }; }
function diskWarning(p, warnPct, blockPct) { const d = diskInfo(p); return { ...d, level: d.freePercent < blockPct ? 'block' : d.freePercent < warnPct ? 'warn' : 'ok' }; }
// Copy -> verify -> swap. The source is never touched until every file is verified; on ANY failure before the swap the
// partially copied destination is removed (rollback) and the source stays exactly as it was. Returns report.
async function migrate(src, dst, { keepBackup = true, onProgress = () => {} } = {}) {
  src = path.resolve(src); dst = path.resolve(dst);
  if (dst === src || dst.startsWith(src + path.sep)) throw new Error('destination inside source');
  const existed = fs.existsSync(dst); fs.mkdirSync(dst, { recursive: true });
  const rollback = () => { if (!existed) fs.rmSync(dst, { recursive: true, force: true }); };
  let man, files, bytes = 0;
  try {
    man = await manifest(src); files = Object.keys(man); let n = 0;
    const total = files.reduce((a, rel) => a + fs.statSync(path.join(src, rel)).size, 0);
    for (const rel of files) { const to = path.join(dst, rel); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(src, rel), to); bytes += fs.statSync(to).size; onProgress(++n, files.length, rel, { bytes, totalBytes: total, phase: 'copy' }); }
    onProgress(n, files.length, '', { bytes, totalBytes: total, phase: 'verify' });
    const bad = await verify(man, dst);
    if (bad.length) throw new Error(`verification failed for ${bad.length} file(s): ${bad.slice(0, 3).join(', ')}`);
  } catch (e) { rollback(); throw e; }
  const backup = `${src}.migrated-${Date.now()}`; fs.renameSync(src, backup);
  let link = 'symlink';
  try { fs.symlinkSync(dst, src, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (e) { fs.renameSync(backup, src); rollback(); throw new Error(`could not create link (${e.code}); original restored. Point primary_path at the new location instead.`); }
  if (!keepBackup) fs.rmSync(backup, { recursive: true, force: true });
  return { files: files.length, bytes, verified: true, link, backup: keepBackup ? backup : null };
}
// Health of one storage location: exists, is it a link (and does it resolve), can we write+delete, free space.
function health(dir, warnPct = 15, blockPct = 3) {
  const r = { path: dir, exists: false, isLink: false, linkTarget: null, linkOk: null, writable: false, ok: false, problems: [] };
  try {
    const l = fs.lstatSync(dir); r.exists = true; r.isLink = l.isSymbolicLink();
    if (r.isLink) { r.linkTarget = fs.readlinkSync(dir); try { fs.realpathSync(dir); r.linkOk = true; } catch { r.linkOk = false; r.problems.push('link target missing'); } }
  } catch { r.problems.push('path does not exist'); return r; }
  if (r.linkOk !== false) {
    const probe = path.join(dir, `.health-${process.pid}-${Date.now()}`);
    try { fs.writeFileSync(probe, 'ok'); fs.rmSync(probe); r.writable = true; } catch (e) { r.problems.push('not writable: ' + e.code); }
    try { Object.assign(r, diskWarning(dir, warnPct, blockPct)); if (r.level !== 'ok') r.problems.push('low disk space (' + r.level + ')'); } catch { /* statfs unsupported */ }
  }
  r.ok = r.exists && r.writable && r.linkOk !== false && r.level !== 'block'; return r;
}
function usage(dir) { let files = 0, bytes = 0; if (fs.existsSync(dir)) for (const rel of walk(dir)) { try { bytes += fs.statSync(path.join(dir, rel)).size; files++; } catch { /* vanished */ } } return { files, bytes }; }
module.exports = { manifest, verify, migrate, diskInfo, diskWarning, hashFile, health, usage };
