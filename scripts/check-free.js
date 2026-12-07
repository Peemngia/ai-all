#!/usr/bin/env node
// Fails (exit 1) if any dependency has a non-allowed licence, a denied (paid-service) package,
// or if committed env/settings files contain paid-service credentials.
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const cfg = pkg.freeCheck;
const ALLOWED = new Set(cfg.allowedLicenses);

function normalize(lic) {
  if (!lic) return null;
  if (typeof lic === 'string') return lic;
  if (Array.isArray(lic)) return lic.map(normalize).filter(Boolean).join(' OR ');
  return lic.type || lic.name || null;
}
// Evaluate a (simple) SPDX expression: A OR B  -> any; A AND B -> all.
function licenseAllowed(expr, allowed = ALLOWED) {
  if (!expr) return false;
  const e = expr.replace(/[()]/g, ' ').trim();
  return e.split(/\s+OR\s+/i).some(or => or.split(/\s+AND\s+/i).every(id => allowed.has(id.trim().replace(/\+$/, ''))));
}
// Only packages that ship to users are licence-gated: the production dependency closure (dependencies +
// optionalDependencies, transitively). Build tooling (electron, electron-builder and everything they pull in)
// is never distributed inside the app, so its licences (e.g. WTFPL, MPL) must not break the build.
function prodClosure(nm) {
  const out = new Map();
  const find = (name, from) => { // Node resolution: nearest node_modules walking up
    for (let d = from; ; d = path.dirname(d)) {
      const p = path.join(d, 'node_modules', name);
      if (fs.existsSync(path.join(p, 'package.json'))) return p;
      if (d === root || d === path.dirname(d)) return null;
    }
  };
  const visit = (name, from) => {
    const dir = find(name, from); if (!dir || out.has(dir)) return;
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); out.set(dir, j);
    for (const dep of Object.keys({ ...j.dependencies, ...j.optionalDependencies })) visit(dep, dir);
  };
  for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) visit(dep, root);
  return [...out.values()];
}
const PAID_ENV = /^[ \t]*(?:export\s+)?([A-Z0-9_]*(?:OPENAI|ANTHROPIC|STRIPE|TWILIO|SENDGRID|PAID|PAYPAL)[A-Z0-9_]*(?:KEY|SECRET|TOKEN))\s*=[ \t]*(\S+)/gm;
function scanEnvText(text) { const hits = []; let m; PAID_ENV.lastIndex = 0; while ((m = PAID_ENV.exec(text))) hits.push(m[1]); return hits; }

function run() {
  const problems = [];
  const all = { ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.devDependencies };
  for (const d of Object.keys(all)) if (cfg.deniedPackages.includes(d)) problems.push(`denied package declared: ${d}`);
  const nm = path.join(root, 'node_modules');
  if (!fs.existsSync(nm)) {
    console.warn('! node_modules missing: only declared deps checked (run npm ci first for a full licence scan)');
    if (process.argv.includes('--strict')) problems.push('node_modules missing (--strict)');
  }
  let scanned = 0;
  const installed = fs.existsSync(nm) ? prodClosure(nm) : [];
  for (const j of installed) {
    const id = `${j.name}@${j.version}`;
    scanned++;
    if (cfg.deniedPackages.includes(j.name)) problems.push(`denied package installed: ${id}`);
    const lic = cfg.overrides[j.name] || normalize(j.license || j.licenses);
    if (!licenseAllowed(lic)) problems.push(`licence not allowed: ${id} -> ${lic || 'UNKNOWN'}`);
  }
  for (const f of ['.env', '.env.example', 'deploy/.env.example']) {
    const p = path.join(root, f);
    if (fs.existsSync(p)) for (const h of scanEnvText(fs.readFileSync(p, 'utf8'))) problems.push(`paid credential variable set in ${f}: ${h}`);
  }
  const seed = require('../server/lib/settings').DEFS;
  for (const d of seed) if (/PAID|STRIPE|OPENAI_KEY/i.test(d.key) && d.value && d.type === 'secret') problems.push(`paid secret has default: ${d.key}`);
  if (problems.length) { console.error('check:free FAILED\n' + problems.map(p => ' - ' + p).join('\n')); process.exit(1); }
  console.log(`check:free OK (${scanned} shipped packages scanned, ${Object.keys(all).length} declared)`);
}
module.exports = { licenseAllowed, scanEnvText, normalize };
if (require.main === module) run();
