const test = require('node:test'), assert = require('node:assert'), { execFileSync } = require('child_process'), path = require('path');
const CF = require('../scripts/check-free'); const S = require('../server/lib/settings'); const T = require('../public/themes.js'); const { RateLimiter, csrfOk, headers } = require('../server/lib/security');
test('licence evaluation: allowed, denied, OR/AND expressions', () => {
  for (const ok of ['MIT', 'Apache-2.0', '(MIT OR GPL-3.0)', 'ISC', 'MIT AND BSD-3-Clause']) assert.ok(CF.licenseAllowed(ok), ok);
  for (const bad of ['GPL-3.0', 'AGPL-3.0', 'UNLICENSED', 'SEE LICENSE IN EULA', '', undefined, 'MIT AND Commercial', 'CC-BY-NC-4.0']) assert.ok(!CF.licenseAllowed(bad), String(bad));
});
test('paid-credential env scan', () => {
  assert.deepStrictEqual(CF.scanEnvText('OPENAI_API_KEY=sk-123\nPORT=3000\nSTRIPE_SECRET_KEY=abc'), ['OPENAI_API_KEY', 'STRIPE_SECRET_KEY']);
  assert.deepStrictEqual(CF.scanEnvText('OPENAI_API_KEY=\n# ANTHROPIC_API_KEY=x'), []);
});
test('npm run check:free passes on this repo', () => { execFileSync('node', [path.join(__dirname, '../scripts/check-free.js')], { stdio: 'pipe' }); });
test('settings engine: 200+ unique parameters, typed validation, no paid-secret defaults', () => {
  assert.ok(S.DEFS.length >= 200, `only ${S.DEFS.length}`); assert.strictEqual(new Set(S.DEFS.map(d => d.key)).size, S.DEFS.length);
  assert.ok(!S.DEFS.some(d => d.type === 'secret' && d.value)); assert.strictEqual(S.DEFS.find(d => d.key === 'catalog.ALLOW_PAID_TOOLS').value, false); assert.ok(S.DEFS.find(d => d.key === 'flag.AUTO_CONFIRM_MODE'));
  assert.throws(() => S.coerce('color', 'red')); assert.throws(() => S.coerce('number', 'abc')); assert.strictEqual(S.coerce('color', '#aBc123'), '#aBc123');
});
test('all themes meet WCAG AA (4.5:1) for text, muted text and button text', () => {
  for (const [n, t] of Object.entries(T.themes)) { assert.ok(T.contrast(t.text, t.bg) >= 4.5, n + ' text'); assert.ok(T.contrast(t.text, t.surface) >= 4.5, n + ' surface'); assert.ok(T.contrast(t.muted, t.bg) >= 4.5, n + ' muted'); assert.ok(T.contrast(t.accentText, t.accent) >= 4.5, n + ' accent'); }
  assert.ok(T.contrast('#000000', '#FFFFFF') === 21);
});
test('rate limiter: burst, refill, isolation (fake clock)', () => {
  let now = 0; const r = new RateLimiter(() => now); for (let i = 0; i < 5; i++) assert.ok(r.hit('a', 60, 5).ok);
  const x = r.hit('a', 60, 5); assert.ok(!x.ok && x.retryAfter >= 1); assert.ok(r.hit('b', 60, 5).ok); now += 2000; assert.ok(r.hit('a', 60, 5).ok);
});
test('CSRF rules and security headers', () => {
  const s = { csrf: 'tok' }; assert.ok(csrfOk('GET', s, '', false)); assert.ok(!csrfOk('POST', s, '', false)); assert.ok(!csrfOk('POST', s, 'bad', false)); assert.ok(csrfOk('POST', s, 'tok', false)); assert.ok(csrfOk('POST', null, '', true));
  const { Settings, seed } = S, { open, migrate } = require('../server/db'); const db = open(':memory:'); migrate(db); seed(db); const st = new Settings(db), h = headers(st, true);
  assert.match(h['Content-Security-Policy'], /default-src 'self'/); assert.match(h['Strict-Transport-Security'], /max-age=31536000/); assert.strictEqual(h['X-Frame-Options'], 'DENY'); assert.ok(!headers(st, false)['Strict-Transport-Security']);
});
