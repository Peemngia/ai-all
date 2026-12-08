> **ใช้ Render แพ็กฟรี?** ดู `DEPLOY-RENDER-FREE.md` (ไม่มีดิสก์ถาวร ต้องใช้ระบบสำรองขึ้นคลาวด์) ส่วนไฟล์นี้อธิบายแบบ Netlify + เซิร์ฟเวอร์ที่มีดิสก์

# Put it on the web with Netlify

**Why two parts?** Netlify hosts static files and short serverless functions. This app's server needs a permanent disk (SQLite database, uploaded files), FFmpeg and long-running streamed replies, which Netlify cannot provide. So:

- **Netlify** serves the website (the `public/` folder) on your domain.
- **A Node host** runs the backend (`server/`). Netlify forwards `/api`, `/dl` and `/s` to it, so the browser only ever talks to your Netlify address (cookies and CSRF work as normal).

## 1. Backend (pick one)
**Render (blueprint included):** New -> Blueprint -> select this repo (`render.yaml`). Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` when asked. It needs a plan with a persistent disk (the file mounts `/data`). Note the URL, e.g. `https://ai-platform-backend.onrender.com`.
**Anything else:** use `deploy/Dockerfile` (Fly.io, Railway, a VPS...). Mount a volume at `/data` and set env vars `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `TRUST_PROXY=1`, `COOKIE_SECURE=1`.

Free hosting tiers that sleep or have no disk will lose data or be slow to wake: use a disk-backed plan for real use.

## 2. Frontend on Netlify
1. Push this folder to GitHub/GitLab.
2. Netlify -> Add new site -> Import from Git. `netlify.toml` already contains the build command and publish folder.
3. Site settings -> Environment variables -> add `BACKEND_URL` = your backend URL (https, no trailing slash).
4. Deploy. Open the site, log in with `ADMIN_EMAIL` / `ADMIN_PASSWORD`, then Admin -> Providers to add AI keys and Admin -> Payments to set where donations go.

Or without Git: `BACKEND_URL=https://... node scripts/netlify-build.js` then drag the generated `netlify-dist/` folder into Netlify Drop.

## Things to check after the first deploy
- **Streaming replies:** Netlify proxies the API. Send a long answer and make sure it streams to the end. If replies are cut off after ~26 seconds on your plan, point your own domain straight at the backend host and serve the website from there (the backend already serves `public/`), using Netlify only for the static pages you want.
- **Uploads:** large uploads are chunked (8 MB each); Netlify's proxy request limit must be at least that. If uploads fail, lower `upload.chunk_bytes` in Admin -> Settings.
- Cookies: after the first login on HTTPS, `security.cookie_secure` should be on (the env var does this).
- The old desktop (Electron) client is no longer needed; it still exists under `electron/` and can be ignored.
