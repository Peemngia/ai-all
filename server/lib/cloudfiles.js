// Uploaded files and payment slips for hosts with a temporary disk: copy them to the same S3-compatible bucket as the database,
// bring them back after a restart, and tidy up rows whose file is gone for good. Text/Office/PDF attachments are small; huge files are skipped on purpose (free buckets are ~10 GB).
const fs = require('fs'), path = require('path'), { DatabaseSync } = require('node:sqlite');
const PRE = 'files/';
// The key is the path below the data folder. Rows written on another machine keep an old absolute prefix, so fall back to the part starting at /uploads/ or /slips/.
function relOf(dataDir, p) {
  if (!p) return null; const abs = path.resolve(p), root = path.resolve(dataDir), r = abs.startsWith(root + path.sep) ? path.relative(root, abs) : ((/[\\/](uploads|slips)[\\/].+$/.exec(abs) || [])[0] || '').slice(1);
  const rel = r.split(path.sep).join('/'); return /^(uploads|slips)\/[^]+$/.test(rel) && !rel.split('/').some(s => s === '' || s === '..' || s === '.') ? rel : null;
}
function rowsOf(dataDir, write) {
  const d = new DatabaseSync(path.join(dataDir, 'app.db'), write ? {} : { readOnly: true });
  return { up: d.prepare("SELECT id,path FROM uploads WHERE path IS NOT NULL AND status='complete'").all().map(r => ({ table: 'uploads', id: r.id, path: r.path })), sl: d.prepare('SELECT id,slip_path AS path FROM donations WHERE slip_path IS NOT NULL').all().map(r => ({ table: 'donations', id: r.id, path: r.path })), d };
}
function create({ dataDir, cfg, client, log = console.log }) {
  const st = { enabled: true, uploaded: 0, skipped: 0, remote: 0, restored: 0, gone: 0, lastError: null, restoring: false };
  const maxFile = cfg.fileMaxBytes, maxTotal = cfg.filesTotalBytes; let remote = null, listedAt = 0;
  async function listRemote(force) { if (!remote || force || Date.now() - listedAt > 3600e3) { const m = new Map(); for (const o of await client.list(cfg.prefix + PRE)) m.set(o.key.slice((cfg.prefix + PRE).length), o.size); remote = m; listedAt = Date.now(); } return remote; }
  async function syncUp() {
    const rm = await listRemote(), { up, sl, d } = rowsOf(dataDir); d.close(); let total = 0; for (const v of rm.values()) total += v; let n = 0, bytes = 0, skipped = 0;
    for (const r of [...up, ...sl]) { const rel = relOf(dataDir, r.path); if (!rel) continue; const abs = path.join(dataDir, rel); let size; try { size = fs.statSync(abs).size; } catch { continue; }
      if (rm.get(rel) === size) continue; if (size > maxFile || total + size > maxTotal) { skipped++; continue; } if (n >= 40 || bytes > 200 * 1024 ** 2) break;
      await client.put(cfg.prefix + PRE + rel, fs.readFileSync(abs)); rm.set(rel, size); total += size; bytes += size; n++; st.uploaded++; }
    st.skipped = skipped; st.remote = rm.size; st.lastError = null;
  }
  // After a restart: put back what the bucket has, repoint rows to this machine's folder, and retire rows whose file does not exist anywhere (only when the bucket was listed successfully).
  async function restore() {
    st.restoring = true; try {
      const rm = await listRemote(true), { up, sl, d } = rowsOf(dataDir, true); let transient = false;
      try { const fix = { uploads: d.prepare('UPDATE uploads SET path=? WHERE id=?'), donations: d.prepare('UPDATE donations SET slip_path=? WHERE id=?') };
        for (const r of [...up, ...sl]) { const rel = relOf(dataDir, r.path); if (!rel) continue; const abs = path.join(dataDir, rel);
          if (!fs.existsSync(abs)) { if (rm.has(rel)) { try { const buf = await client.get(cfg.prefix + PRE + rel); if (buf) { fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 }); const tmp = abs + '.part'; fs.writeFileSync(tmp, buf); fs.renameSync(tmp, abs); st.restored++; } else transient = true; } catch (e) { transient = true; st.lastError = String(e.message || e).slice(0, 200); } } }
          if (fs.existsSync(abs)) { if (path.resolve(r.path) !== abs) fix[r.table].run(abs, r.id); }
          else if (!transient && !rm.has(rel)) { if (r.table === 'uploads') d.prepare("UPDATE uploads SET status='purged' WHERE id=?").run(r.id); else d.prepare('UPDATE donations SET slip_path=NULL WHERE id=?').run(r.id); st.gone++; } }
      } finally { d.close(); }
      if (st.restored || st.gone) log(`cloud files: restored ${st.restored}, retired ${st.gone} rows whose file was never backed up`);
    } finally { st.restoring = false; }
  }
  return { state: st, syncUp, restore };
}
module.exports = { create, relOf };
