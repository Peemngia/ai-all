const crypto = require('crypto');
// Token-bucket limiter (in-memory; swap for SQLite/Redis when scaling past one process).
class RateLimiter {
  constructor(now = () => Date.now()) { this.b = new Map(); this.now = now; }
  hit(key, limitPerMin, burst = limitPerMin) {
    const t = this.now(), r = limitPerMin / 60000; let s = this.b.get(key) || { tokens: burst, t };
    s.tokens = Math.min(burst, s.tokens + (t - s.t) * r); s.t = t;
    const ok = s.tokens >= 1; if (ok) s.tokens -= 1; this.b.set(key, s);
    return { ok, retryAfter: ok ? 0 : Math.ceil((1 - s.tokens) / r / 1000) };
  }
  sweep(ttlMs = 600000) { const t = this.now(); for (const [k, s] of this.b) if (t - s.t > ttlMs) this.b.delete(k); }
}
function headers(S, https) {
  const h = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': S.get('security.x_frame_options'), 'Referrer-Policy': S.get('security.referrer_policy'), 'Permissions-Policy': S.get('security.permissions_policy'), 'Cross-Origin-Opener-Policy': 'same-origin' };
  if (S.get('security.csp_enabled')) h['Content-Security-Policy'] = `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' ${S.get('security.csp_extra_img')}; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`;
  if (https && S.get('security.hsts_enabled')) h['Strict-Transport-Security'] = `max-age=${S.get('security.hsts_max_age')}; includeSubDomains`;
  return h;
}
// Double-submit CSRF: cookie-session requests with unsafe methods must echo the per-session token.
function csrfOk(method, session, headerToken, usedBearer) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method) || usedBearer) return true;
  if (!session || !headerToken) return false;
  const a = Buffer.from(session.csrf), b = Buffer.from(String(headerToken));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
module.exports = { RateLimiter, headers, csrfOk };
