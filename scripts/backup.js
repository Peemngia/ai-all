#!/usr/bin/env node
// Consistent online SQLite backup (VACUUM INTO) + retention + integrity check. Run nightly via cron/systemd/Docker.
const { DatabaseSync } = require('node:sqlite'); const fs = require('fs'), path = require('path');
function backup({ dataDir = process.env.DATA_DIR || './data', keep = 14, now = new Date() } = {}) {
  const src = path.join(dataDir, 'app.db'), dir = path.join(dataDir, 'backups'); fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `app-${now.toISOString().replace(/[:.]/g, '-')}.db`), db = new DatabaseSync(src);
  try { db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`); } finally { db.close(); }
  const chk = new DatabaseSync(out); const ok = chk.prepare('PRAGMA integrity_check').get().integrity_check === 'ok'; chk.close();
  if (!ok) { fs.rmSync(out); throw new Error('backup failed integrity check'); }
  const all = fs.readdirSync(dir).filter(f => /^app-.*\.db$/.test(f)).sort(); for (const f of all.slice(0, Math.max(0, all.length - keep))) fs.rmSync(path.join(dir, f));
  return out;
}
module.exports = { backup };
if (require.main === module) console.log('backup written:', backup({ keep: +process.env.BACKUP_KEEP || 14 }));
