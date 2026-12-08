const { DatabaseSync } = require('node:sqlite'); // built into Node >= 22.5 (SQLite is public domain)
const fs = require('fs'), path = require('path');
function open(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  return db;
}
function migrate(db, dir = path.join(__dirname, '..', 'migrations')) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations(name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL DEFAULT (unixepoch()))');
  const done = new Set(db.prepare('SELECT name FROM schema_migrations').all().map(r => r.name));
  const applied = [];
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
    if (done.has(f)) continue;
    db.exec('BEGIN');
    try { db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); db.prepare('INSERT INTO schema_migrations(name) VALUES(?)').run(f); db.exec('COMMIT'); applied.push(f); }
    catch (e) { db.exec('ROLLBACK'); throw new Error(`migration ${f} failed: ${e.message}`); }
  }
  return applied;
}
const q = db => ({ all: (s, ...p) => db.prepare(s).all(...p), get: (s, ...p) => db.prepare(s).get(...p), run: (s, ...p) => db.prepare(s).run(...p) });
module.exports = { open, migrate, q };
