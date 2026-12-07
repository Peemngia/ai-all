// Netlify build: copies public/ to dist/ and writes the proxy rules that send API traffic to the backend.
// Netlify only hosts static files + short serverless functions, so the Node server (SQLite, uploads, FFmpeg, streaming) runs elsewhere
// (Render/Fly/Railway/VPS - see DEPLOY-NETLIFY.md) and Netlify forwards /api, /dl, /s to it, which keeps everything same-origin (cookies + CSRF just work).
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..'), dist = path.join(root, 'netlify-dist');
let backend = String(process.env.BACKEND_URL || '').trim().replace(/\/+$/, '');
if (!/^https:\/\/[^\s/]+(\/[^\s]*)?$/.test(backend)) { console.error('BACKEND_URL must be set to your backend, e.g. https://my-ai.onrender.com (https only). Netlify -> Site settings -> Environment variables.'); process.exit(1); }
fs.rmSync(dist, { recursive: true, force: true }); fs.cpSync(path.join(root, 'public'), dist, { recursive: true });
// the QR scanner library is served by the backend normally; ship it as a static file here
try { fs.mkdirSync(path.join(dist, 'vendor'), { recursive: true }); fs.copyFileSync(path.join(root, 'node_modules', 'jsqr', 'dist', 'jsQR.js'), path.join(dist, 'vendor', 'jsQR.js')); } catch { console.warn('jsqr not installed: QR scanning will be unavailable'); }
// "!" = force: the rule applies even if a file with that path exists. 200 = proxy (rewrite), not redirect.
fs.writeFileSync(path.join(dist, '_redirects'), [`/api/*  ${backend}/api/:splat  200!`, `/dl/*  ${backend}/dl/:splat  200!`, `/s/*  ${backend}/s/:splat  200!`, '/admin  /admin.html  200', ''].join('\n'));
fs.writeFileSync(path.join(dist, '_headers'), ['/*', '  X-Content-Type-Options: nosniff', '  Referrer-Policy: same-origin', '  X-Frame-Options: DENY', "  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'", '/preview.html', '  X-Frame-Options: SAMEORIGIN', "  Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; frame-ancestors 'self'", '/i18n/*', '  Cache-Control: no-cache', ''].join('\n'));
console.log('netlify-dist/ ready, proxying /api /dl /s ->', backend);
