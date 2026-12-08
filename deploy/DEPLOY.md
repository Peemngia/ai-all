# Deployment

## A. Docker Compose + Caddy (automatic HTTPS)
```bash
cd deploy
printf 'DOMAIN=ai.example.com\nADMIN_EMAIL=you@example.com\nADMIN_PASSWORD=ChangeMe12345\n' > .env
docker compose up -d --build
```
Then, as super admin, set `security.trust_proxy=true` and `security.cookie_secure=true` (Admin -> Settings) so HSTS/secure cookies are active behind Caddy.
Open ports 80/443 and point DNS at the host. No paid service is involved (Let's Encrypt is free).

## B. systemd + Nginx
```bash
sudo useradd -r -m -d /opt/aiplatform aiplatform
sudo -u aiplatform git clone <repo> /opt/aiplatform/app && cd /opt/aiplatform/app && npm ci --omit=dev
sudo apt install ffmpeg nginx certbot python3-certbot-nginx
```
`/etc/systemd/system/aiplatform.service`
```ini
[Service]
User=aiplatform
WorkingDirectory=/opt/aiplatform/app
Environment=DATA_DIR=/opt/aiplatform/data HOST=127.0.0.1 PORT=3000
EnvironmentFile=/opt/aiplatform/.env
ExecStart=/usr/bin/node --no-warnings server/index.js
Restart=on-failure
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/opt/aiplatform/data
[Install]
WantedBy=multi-user.target
```
`/etc/systemd/system/aiplatform-backup.timer` -> `OnCalendar=*-*-* 03:00:00`, service runs `node scripts/backup.js` with the same env.
Nginx: `client_max_body_size 9m; proxy_pass http://127.0.0.1:3000; proxy_set_header X-Forwarded-Proto $scheme; proxy_buffering off;` (buffering off keeps SSE job progress live), then `sudo certbot --nginx -d ai.example.com`.

## Desktop (.exe)
`npm install && npm run desktop` to run; `npm run desktop:build` for NSIS/AppImage/dmg installers.
Set `APP_URL=https://ai.example.com` to make the desktop app a thin client for your server.
