const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), os = require('os'), path = require('path'); const { backup } = require('../scripts/backup'); const { open, q } = require('../server/db'); const { boot } = require('./helpers');
test('nightly backup is a valid, restorable copy and retention prunes old files', async () => {
  const t = await boot(); try {
    const dir = t.app.dataDir; for (let i = 0; i < 4; i++) backup({ dataDir: dir, keep: 2, now: new Date(Date.UTC(2026, 0, 1 + i)) });
    const files = fs.readdirSync(path.join(dir, 'backups')); assert.strictEqual(files.length, 2); const copy = open(path.join(dir, 'backups', files.at(-1)));
    assert.strictEqual(q(copy).get('SELECT COUNT(*) n FROM users').n, 1); assert.ok(q(copy).get('SELECT COUNT(*) n FROM settings').n >= 200); copy.close();
  } finally { t.close(); }
});
