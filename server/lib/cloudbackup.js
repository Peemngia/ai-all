// Keeps the SQLite database alive on hosts with a temporary disk (Render free, Koyeb free ...): restore at boot, back up while running and on shutdown.
// Saved: the database (users, chats, settings, payment destinations, encrypted API keys) AND uploaded files / payment slips up to BACKUP_FILE_MAX_MB each (default 25) and BACKUP_FILES_TOTAL_MB overall (default 3000). Bigger files stay on the temporary disk only; BACKUP_FILES=0 turns file backup off.
const fs = require('fs'), path = require('path'), zlib = require('zlib'), os = require('os');
const { DatabaseSync } = require('node:sqlite'), S3 = require('./s3'), Files = require('./cloudfiles');

function configFromEnv(env = process.env) {
  const need = ['BACKUP_S3_ENDPOINT', 'BACKUP_S3_BUCKET', 'BACKUP_S3_KEY_ID', 'BACKUP_S3_SECRET']; if (need.some(k => !env[k])) return null;
  return { endpoint: env.BACKUP_S3_ENDPOINT, bucket: env.BACKUP_S3_BUCKET, id: env.BACKUP_S3_KEY_ID, secret: env.BACKUP_S3_SECRET, region: env.BACKUP_S3_REGION || 'auto', prefix: (env.BACKUP_S3_PREFIX || 'ai-platform/').replace(/^\/+/, '').replace(/([^/])$/, '$1/'), intervalMin: Math.max(1, +env.BACKUP_INTERVAL_MIN || 5), files: env.BACKUP_FILES !== '0', fileMaxBytes: Math.round((+env.BACKUP_FILE_MAX_MB || 25) * 1024 ** 2), filesTotalBytes: Math.round((+env.BACKUP_FILES_TOTAL_MB || 3000) * 1024 ** 2) };
}
const clientOf = (cfg, fetchImpl) => S3.client({ endpoint: cfg.endpoint, bucket: cfg.bucket, id: cfg.id, secret: cfg.secret, region: cfg.region, fetchImpl });
const okDb = file => { const d = new DatabaseSync(file, { readOnly: true }); try { return d.prepare('PRAGMA integrity_check').get().integrity_check === 'ok' && !!d.prepare("SELECT 1 FROM sqlite_master WHERE name='users'").get(); } finally { d.close(); } };

// Boot step. No local DB -> fetch the latest backup. Returns 'present' | 'restored' | 'none' (no backup yet: a brand-new install).
// A failed download THROWS: starting empty and then overwriting a good backup with an empty database would destroy the data.
async function restoreIfMissing({ dataDir, cfg, fetchImpl, log = console.log }) {
  const dbFile = path.join(dataDir, 'app.db'); if (fs.existsSync(dbFile)) return 'present'; if (!cfg) return 'none';
  const gz = await clientOf(cfg, fetchImpl).get(cfg.prefix + 'app.db.gz'); if (!gz) { log('cloud backup: no backup found, starting fresh'); return 'none'; }
  fs.mkdirSync(dataDir, { recursive: true }); const tmp = dbFile + '.restore'; fs.writeFileSync(tmp, zlib.gunzipSync(gz, { maxOutputLength: 2 * 1024 ** 3 }));
  if (!okDb(tmp)) { fs.rmSync(tmp, { force: true }); throw new Error('downloaded backup failed the integrity check'); } fs.renameSync(tmp, dbFile); log(`cloud backup: restored database (${gz.length} bytes)`); return 'restored';
}
function snapshot(dbFile) { // consistent copy of the live database, gzipped
  const tmp = path.join(os.tmpdir(), `snap-${process.pid}-${Date.now()}.db`), d = new DatabaseSync(dbFile); try { d.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`); } finally { d.close(); }
  try { if (!okDb(tmp)) throw new Error('snapshot failed the integrity check'); return zlib.gzipSync(fs.readFileSync(tmp), { level: 6 }); } finally { fs.rmSync(tmp, { force: true }); }
}
function createBackup({ dataDir, cfg, fetchImpl, log = console.log }) {
  const dbFile = path.join(dataDir, 'app.db'), c = cfg && clientOf(cfg, fetchImpl), files = c && cfg.files !== false ? Files.create({ dataDir, cfg, client: c, log }) : null, st = { configured: !!cfg, lastOk: null, lastError: null, lastBytes: 0, runs: 0, files: files ? files.state : null }; let lastSig = '', timer = null, running = null;
  const sig = () => ['', '-wal', '-shm'].map(x => { try { return fs.statSync(dbFile + x).mtimeMs; } catch { return 0; } }).join(':');
  async function run({ force = false } = {}) {
    if (!c) return st; if (running) return running; if (!force && sig() === lastSig) return st;
    running = (async () => { const before = sig(); try { const gz = snapshot(dbFile); await c.put(cfg.prefix + 'app.db.gz', gz); await c.put(`${cfg.prefix}app-day${new Date().getUTCDay()}.db.gz`, gz); // 7 rotating daily copies
        lastSig = before; Object.assign(st, { lastOk: Date.now(), lastError: null, lastBytes: gz.length, runs: st.runs + 1 }); if (files) await files.syncUp().catch(e => { files.state.lastError = String(e.message || e).slice(0, 300); log('cloud files backup failed: ' + files.state.lastError); }); } catch (e) { st.lastError = String(e.message || e).slice(0, 300); log('cloud backup failed: ' + st.lastError); } finally { running = null; } return st; })(); return running;
  }
  return { state: st, run, restoreFiles: async () => { if (files) await files.restore(); }, start() { if (c && !timer) { timer = setInterval(() => run().catch(() => {}), cfg.intervalMin * 60e3); timer.unref(); setTimeout(() => run({ force: true }).catch(() => {}), 20000).unref(); } }, stop() { clearInterval(timer); timer = null; } };
}
module.exports = { configFromEnv, restoreIfMissing, snapshot, createBackup };
