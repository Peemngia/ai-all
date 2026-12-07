const { createApp } = require('./app');
const app = createApp();
// Hosting helpers: platforms like Render/Fly sit behind a proxy (and Netlify in front of that), so these can be switched on with env vars
// instead of opening Admin -> Settings on a fresh deploy. TRUST_PROXY=1 reads client IPs from X-Forwarded-For; COOKIE_SECURE=1 marks cookies Secure (needs HTTPS).
if (process.env.TRUST_PROXY === '1') app.S.set('security.trust_proxy', true);
if (process.env.COOKIE_SECURE === '1') app.S.set('security.cookie_secure', true);
app.start().then(p => console.log(`listening on port ${p}`));
