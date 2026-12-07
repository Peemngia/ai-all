#!/usr/bin/env node
// Temporary public URL for friends, using the free localtunnel service (same idea as the old "รันเซิฟ.bat").
// Anyone with the URL can reach your login page: keep app.registration_mode on "invite" and use HTTPS-only links.
// Permanent alternative: deploy/DEPLOY.md. Alternative tunnel: cloudflared tunnel --url http://localhost:PORT
const { spawn } = require('child_process'), port = process.argv[2] || process.env.PORT || '3000';
console.log(`Opening a tunnel to http://localhost:${port} ... (Ctrl+C to stop). Put the printed https URL into Admin -> Invites -> public address.`);
const p = spawn(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['--yes', 'localtunnel', '--port', port], { stdio: 'inherit' });
p.on('exit', c => process.exit(c ?? 0));
