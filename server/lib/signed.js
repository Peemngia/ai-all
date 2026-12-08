// Short-lived HMAC-signed tokens (download / preview links). Stateless: nothing is stored server-side.
const crypto = require('crypto');
const sub = master => crypto.createHmac('sha256', master).update('signed-links/v1').digest();
function sign(master, payload, ttlSec = 60, now = Date.now()) {
  const p = Buffer.from(JSON.stringify({ ...payload, e: now + ttlSec * 1000 })).toString('base64url');
  return p + '.' + crypto.createHmac('sha256', sub(master)).update(p).digest('base64url');
}
function verify(master, token, now = Date.now()) {
  const [p, g] = String(token || '').split('.'); if (!p || !g) return null;
  const h = crypto.createHmac('sha256', sub(master)).update(p).digest('base64url');
  if (g.length !== h.length || !crypto.timingSafeEqual(Buffer.from(g), Buffer.from(h))) return null;
  try { const o = JSON.parse(Buffer.from(p, 'base64url')); return o.e > now ? o : null; } catch { return null; }
}
module.exports = { sign, verify };
