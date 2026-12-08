const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path'); const P = f => path.join(__dirname, '../public', f);
const th = JSON.parse(fs.readFileSync(P('i18n/th.json'), 'utf8')), en = JSON.parse(fs.readFileSync(P('i18n/en.json'), 'utf8'));
test('TH and EN dictionaries have identical keys and no empty strings', () => { assert.deepStrictEqual(Object.keys(th).sort(), Object.keys(en).sort()); for (const d of [th, en]) for (const [k, v] of Object.entries(d)) assert.ok(v.trim(), k); });
test('every t(...) / data-i18n key used by the UI exists in both languages', () => {
  const src = ['app.js', 'chat.js', 'admin.js', 'admin-ai.js', 'admin-pay.js', 'help.js', 'admin-more.js', 'common.js', 'index.html', 'admin.html', 'uploader.js'].map(f => fs.readFileSync(P(f), 'utf8')).join('\n'); const used = new Set();
  for (const m of src.matchAll(/\bt\('([\w.]+)'/g)) used.add(m[1]); for (const m of src.matchAll(/data-i18n(?:-ph)?="([\w.]+)"/g)) used.add(m[1]);
  for (const m of src.matchAll(/t\('(adm|st|fb)\.' \+/g)) { /* dynamic prefixes are covered below */ }
  const missing = [...used].filter(k => !k.endsWith('.') && !k.endsWith('_')).filter(k => !(k in th) || !(k in en)); assert.deepStrictEqual(missing, []);
  for (const s of ['new', 'planned', 'in_progress', 'done', 'declined']) assert.ok(th['st.' + s] && en['st.' + s]); for (const k of ['feature', 'bug', 'improvement']) assert.ok(th['fb.' + k]);
  for (const a of ['dashboard', 'settings', 'users', 'payments', 'tools', 'feedback', 'logs', 'sessions']) assert.ok(th['adm.' + a] && en['adm.' + a]);
});
test('UI is CSP-safe: no inline <script> bodies, no external hosts', () => { for (const f of ['index.html', 'admin.html']) { const h = fs.readFileSync(P(f), 'utf8'); assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(h), f); assert.ok(!/https?:\/\//.test(h.replace(/xmlns="[^"]+"/g, '')), f); } });
