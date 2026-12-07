// Optional antivirus adapter (ClamAV is free/GPL-2.0, run as a separate local program; nothing is linked or bundled).
// Disabled by default. Args are passed as an array - no shell. Exit codes follow clamscan: 0 clean, 1 infected, 2 error.
const { spawn } = require('child_process');
function scan(file, S) {
  return new Promise(resolve => {
    if (!S.get('av.enabled')) return resolve({ ok: true, skipped: true });
    const bin = S.get('av.bin'), c = spawn(bin, ['--no-summary', '--', file], { shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin) }); let out = '';
    const to = setTimeout(() => c.kill('SIGKILL'), S.get('av.timeout_ms'));
    c.stdout.on('data', d => out += d);
    const unavailable = why => resolve(S.get('av.fail_closed') ? { ok: false, reason: `antivirus unavailable (${why})` } : { ok: true, skipped: true });
    c.on('error', e => { clearTimeout(to); unavailable(e.code || e.message); });
    c.on('close', code => { clearTimeout(to); code === 0 ? resolve({ ok: true }) : code === 1 ? resolve({ ok: false, reason: 'malware detected: ' + out.trim().slice(0, 200) }) : unavailable('exit ' + code); });
  });
}
module.exports = { scan };