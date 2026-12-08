# Free AI Platform (Claude-style web + desktop client)

100% free / open-source. No paid keys. Node >= 22.5, SQLite (built in), FFmpeg on PATH for video tools.

```bash
ADMIN_PASSWORD='ChangeMe12345' npm start      # http://127.0.0.1:3000  (admin UI: /admin)
npm install                                   # only needed for QR (qrcode), QR scanning (jsqr), desktop (electron)
npm test                                      # 59 tests (server, security, i18n, AI gateway, importer)
npm run check:free                            # licence + paid-credential gate (use --strict in CI)
npm run backup                                # consistent SQLite backup + retention (also nightly via backup.enabled / backup.hour_local)
npm run import:aihub -- <old-folder>          # bring users, keys, chats, invites, logs over from the old AI Hub (รันai)
npm run tunnel                                # temporary public URL for friends (free, localtunnel); see Admin -> Invites
npm run desktop                               # Electron shell (APP_URL=https://... for thin client)
npm run desktop:build                         # Windows .exe (portable + installer) -> dist/   (or double-click build-exe.bat)
```
Chat needs at least one AI: Admin -> **AI providers** -> paste a key under any provider ("Set up & test"), enable local Ollama, or keep using the legacy `ai.provider_url` setting.
Deployment: see `deploy/DEPLOY.md` (Docker Compose + Caddy, or systemd + Nginx).

## Layout
`server/app.js` HTTP core, router, CSRF, rate limits, headers - `server/routes/*` API - `server/lib/*` PromptPay, AES slips, chunk/magic-byte
logic, storage migration, FFmpeg queue, AI provider adapters, settings engine (~320 keys) - `migrations/` SQL - `public/` client + admin (TH/EN) - `tests/`.

## Known gaps (be aware before production)
- Zero-dependency server (`node:http`, `node:sqlite`) instead of Express/better-sqlite3. `node:sqlite` is still flagged experimental in Node 22.
- UI smoke-tested in headless Chromium (all pages + admin tabs load without console errors); QR (`qrcode`/`jsqr`), Electron packaging and Docker files were not executed.
- Desktop build needs Electron >= 35 (Node 22) because the server uses `node:sqlite`. FFmpeg is NOT bundled in the .exe: install it and put it on PATH (or set `ffmpeg.bin` in Admin) to use video tools.
- OCR-based blur of slips is not implemented; privacy mode is the monochrome card (`slip.redaction_mode=card`). `slip.ocr_blur_enabled` is a placeholder.
- Several settings exist for the admin to edit but are not yet read by code (e.g. `email.*`, `security.two_factor_enabled`, `security.admin_ip_allowlist`,
  `i18n.buddhist_calendar`, `catalog.allow_user_suggestions`, `backup.*` retention is live; the nightly job runs inside the server while it is up). Grep `S.get(` to see what is live.
- AI-tool seed data lists limits qualitatively; verify each provider's current free tier before publishing.
- Rate limiter is in-memory (single process). Login lockout is per-email in memory.
- Chat attachments: images, PDFs and text/code reach the model; docx/xlsx/zip/video/audio are listed to the model by name only. PDFs need a model/provider that accepts PDF input (Claude, Gemini, OpenAI); other OpenAI-compatible services return their own error.
- Voice input uses the browser's SpeechRecognition (Chrome/Edge send audio to the browser vendor's service); it is a no-op in Firefox and Electron. Hide it with `flag.voice_input`.
- `ai.keep_logs` stores prompts and replies for admins to read. The login dialog tells users; keep `ai.retention_days` short and see your local privacy law.
- The old single-file `.exe` build (Node SEA) is not ported: this server is many files + SQLite. Use `npm run desktop:build` (Electron) instead.

## Phase 1 - Files & storage (done)
`My files` page + API under `/api/files`: safe download (owner check, path containment inside configured storage roots, magic bytes re-checked, `nosniff`, sandbox CSP),
zip preview without extracting, safe extract (zip-slip / zip-bomb / CRC / blocked-type checks), streamed zip download of files or extracted folders (no ZIP64: < 4 GiB),
trash with restore + auto-purge (`files.trash_days`), optional versioning (`files.versioning_enabled`, `files.versions_keep` = total versions incl. current),
block-list (`upload.blocked_ext`) next to the allow-list, optional ClamAV adapter (`av.enabled`, OFF by default; ClamAV is a separate GPL program, nothing bundled),
storage admin tab: per-location health (link target, write probe, free space), usage, background migration with progress, SHA-256 verification, rollback, symlink/junction swap.
New settings: `files.*`, `zip.*`, `av.*`, `upload.blocked_ext`. Migration: `migrations/002_files.sql` (runs automatically; existing data kept).
New dependencies: none (zip reader/writer is `server/lib/zip.js`, uses node:zlib only).
Known limits: a "folder" is an extracted zip (no free-form folder tree yet); no ZIP64; ZIP encryption unsupported (entry skipped).

## AI Hub merge (v0.2.0) - everything from the old รันai except its admin panel
Source: the single-file `ai-hub.js`. Its admin panel was not copied; this project's admin was extended instead (see below).

**Chat** (`public/chat.js`, `server/routes/ai.js`, `server/lib/providers.js`)
- Many AIs, three wire formats: `openai` (OpenAI, Grok, DeepSeek, Mistral, Groq, OpenRouter, Together, OX Alpha, Ollama, any compatible API), `anthropic` (Claude), `gemini`. 10 providers are pre-seeded, unusable until an admin adds a key (Ollama is seeded disabled).
- Streaming replies (SSE) with a stop button, regenerate in place, edit & resend, copy, delete a message, copy code blocks, markdown-lite rendering.
- **Compare mode**: one question to up to `ai.compare_max` AIs in parallel, shown side by side.
- Live model list per provider (cached `ai.models_cache_sec`) + typing any model name; falls back to suggestions and tells why.
- Attachments: paste / drag-drop / pick; images are resized in the browser (`ai.image_max_px`), PDFs and images are uploaded through the normal resumable uploader (virus/magic-byte checks, quota, appear in My files), text/code is inlined. "Pick from my files" and "Send to chat" from My files. Only the newest `ai.recent_files_with_data` turns carry file bytes.
- Personas and quick prompts (editable JSON settings `ai.personas`, `ai.quick_commands`), system prompt, temperature (blank = provider default), font size, voice input and read-aloud, Ctrl+K new chat, Esc stops.
- Chat list: search, pin, rename (double-click), delete; export Markdown / all chats JSON, import JSON (also the old AI Hub export format).
- Public read-only **share links** (`/s/<id>`, `noindex`, HTML-escaped, optional TTL `share.ttl_days`); owners and admins can revoke.
- Per-user **daily quota** (`ai.daily_quota`, per-user override, 0 = unlimited, admins exempt), per-minute rate limit (`rate.chat_per_min`), maintenance mode, site notice (`app.notice`), terms text (`app.terms_text`).
- Registration modes `open | invite | closed` (`app.registration_mode`) with invite codes (max uses, expiry, copyable link `/?invite=CODE`). Password change in Settings.
- Themes: the old four grayscale themes are covered by `mono-bw`, `mono-gray` + new `mono-black`, `mono-light`.

**Files**: HTTP Range downloads, inline preview via short-lived signed links (`/dl/<token>`, `files.signed_link_ttl_sec`, default 60 s), rename (same file kind only), send to chat.

**Admin** (new tabs: AI providers, Prompts, Invites, Shared chats, System; Dashboard, Settings and Users rewritten)
- Providers: card per provider, quick setup guide with one-click "Set up & test", test button, model loader, add custom providers. Keys are AES-256-GCM encrypted (sub-key of the app master key, bound to the provider id) and never returned by any API.
- Prompts: full log with search, filters (user, AI, status, dates, has files), detail view incl. kept attachments, CSV/JSON export (formula-injection safe), purge by age. Reading prompts is admin-only and is itself written to the activity log.
- Users: per-user quota, last seen, chats count, view chats, reset password, sign out, ban, clear chats, delete (anonymises the account and wipes chats/files/shares).
- Settings: grouped, searchable, dirty highlighting, one-click reset to default, batch save, enum validation. Dashboard: AI usage (7-day chart, per-AI count and latency, top users, success rate). System: uptime/memory/DB size, maintenance toggle, backup now/download, purge.
- Housekeeping every hour: prompt-log retention (`ai.retention_days`), activity-log retention (`security.log_retention_days`, previously not enforced), expired shares, nightly backup.

**Migration**: `migrations/003_ai_hub.sql` runs automatically. Existing conversations keep working. `npm run import:aihub -- <old folder>` imports the old data (see header of `scripts/import-aihub.js`); old users sign in as `<name>@aihub.local` with their old password, which is upgraded to the new hash on first login.

**Changed defaults**: `ai.stream` true, `ai.temperature` -1 (= provider default; newer OpenAI models reject other values), `ai.max_tokens` 8192, `security.permissions_policy` allows the microphone for same-origin. The server refuses to start when paid-service env vars (Stripe, Twilio, ...) are set unless `ALLOW_PAID_TOOLS=true`.

## v0.3.0 - AI status, free/paid labels, provider-first picker, payment destinations

**Live AI status** (`server/lib/status.js`, public page `#/status`, `GET /api/status`)
- Every enabled provider is probed every `status.interval_min` minutes (default 15). `status.probe_mode=models` reads the model list (no tokens); `chat` sends a 1-word prompt. If the model list fails and `status.chat_fallback` is on, a tiny chat probe decides.
- States: working, slow/unstable, not working (after `status.down_after_failures` failures in a row), not set up, turned off, maintenance. Three failed real chats in a row within 30 min also show "slow/unstable".
- Admin can force **maintenance** / **down** with a message; maintenance always blocks chat. Automatic "down" only blocks when `status.block_down` is on.
- Users see only a coarse reason (quota, auth, timeout...); raw upstream errors are admin-only. `status.public=false` requires login.

**Free / paid**: each provider has pricing `free | freemium | paid | local`; each model is labelled free / limited / paid (admin rule > provider kind > `:free` suffix or API price 0). Admin -> Providers -> "Models & rules" can relabel or hide a model; hidden models are refused by `/api/chat` for non-admins. Defaults reflect what vendors advertise and change often: verify.

**Picker**: choose the provider first, then its model (locked until a provider is chosen). `ai.require_provider_choice` (default on) disables silent defaults.

**Payments** (Admin -> Payments): several destinations at once (PromptPay, bank, TrueMoney, PayPal, crypto, link, text). Changing a destination needs `super_admin` and is written to the activity log with the account masked. Also: slip queue with filters and review note, manual (cash) entries, monthly/method stats, goal bar (`donate.goal_thb`, `donate.goal_period`), CSV export. The old `donate.promptpay_*` / `donate.bank_*` settings are imported once, then removed.

**Removed as duplicates**: the provider-presets grid and `/api/admin/provider-presets` (guide text now lives on each provider card), the separate Donations tab, the second health check for AI rows in the tools catalogue (they use provider status), and the SEED/PRESETS pair (single `CATALOG`).

**Also**: `security.admin_ip_allowlist` now works (loopback always allowed). Migration `004_status_payments.sql` runs automatically. Not done: admin 2FA, payment gateways (Stripe etc.).

## v0.3.1 - claude.ai-style sidebar, Netlify, history search

- **Sidebar** now holds only: new chat, search, chat history grouped (Pinned / Today / Yesterday / 7 days / 30 days / Older) with a "..." menu per chat (pin, rename, delete). Tools, files, status, donate, settings, theme, language, admin and logout moved into the account menu at the bottom. On phones the sidebar is a slide-in drawer; on desktop it can be hidden (state remembered). Shortcuts: Ctrl/Cmd+K search chats, Ctrl/Cmd+Shift+O new chat, Ctrl/Cmd+B toggle sidebar.
- **History search** looks inside message text, not just titles. Settings -> "Delete all chats" (`DELETE /api/conversations?all=1`).
- **Web hosting:** see `DEPLOY-NETLIFY.md` (static site on Netlify, backend on a disk-backed Node host; `scripts/netlify-build.js`, `netlify.toml`, `render.yaml`). `TRUST_PROXY=1` / `COOKIE_SECURE=1` env vars added. Installable as a web app (manifest + icon).
- Fixed: `chat.hint` showed as a raw key on the empty chat screen.

## v0.3.2 - desktop program is back (same code as the website)

One code base, two ways to run it:
- **Desktop program (Electron):** double-click `start-desktop.bat` (or `npm install && npm run desktop`) to run it right away, or `build-exe.bat` to produce the installable / portable `.exe` in `dist/`. Data lives in the per-user app folder; the first-run admin login is shown in a dialog and saved to `FIRST-RUN-ADMIN.txt`. It includes everything from v0.3.x: status page, provider-first picker, payments admin, the new chat-history sidebar.
- **Website:** see `DEPLOY-NETLIFY.md`. Its build now writes to `netlify-dist/` so it can never overwrite the `.exe` files in `dist/`.

## v0.4.0 - smarter AI, files from the AI, big uploads, help & feedback everywhere

- **Smarter AI** (`server/lib/smart.js`): every chat now starts with quality rules (reply in the user's language, no invented facts, verify maths/logic), the user's current date/time and time zone, optional per-user **custom instructions** (Settings), optional **deep-thinking** mode (checkbox per message) and an **AI-written chat title** after the first answer. Everything is switchable in Admin -> Smart AI (`ai.smart_enabled`, `ai.smart_prompt`, `ai.deep_enabled`, `ai.custom_instructions_enabled`, `ai.ai_titles`).
- **Files from the AI:** the AI writes a fenced block named `file:<name>`; the chat shows a card with Download, Save to My Files and, for several files, Download all (.zip, built in the browser). Text formats only (md, txt, csv, json, html, py, sql ...); saving to My Files obeys the allowed-extension list. Switch with `ai.file_output`.
- **Big uploads:** the hidden 1 GiB ceiling (server and browser) is gone. The limit is now whatever Admin -> Uploads & space says (MB/GB/TB, 1 TiB sanity ceiling), with per-user quota, chunk size, parallelism, allowed extensions and a free-disk-space check (a file needs ~2x its size free while assembled). A 600 MB chunked upload was verified end to end (SHA-256 matched, flat memory). Behind Netlify/proxies lower the chunk size if requests are limited.
  The AI can only *read* attachments up to `ai.max_*_bytes`; larger files are stored and downloadable but not fed to the model.
- **Help & feedback:** `#/help` how-to (searchable, Thai/English, admin section for staff); every page has "Help for this page" and "Feedback about this page" (also in the account menu); reports are tagged with the system area (filter on the Feedback page). 👍/👎 under AI answers feeds Admin -> Smart AI (per provider/model totals + comments).
- **System check** (Admin): node, database, AI provider, FFmpeg, QR, OCR, email, payment destination, disk, HTTPS, plus version/uptime/memory.
- Migration `005_smart_feedback.sql` runs automatically.

## v0.5.0 - agent layer: tools, memory, summaries, planning, rich answers, safe previews

The app cannot make a small model as capable as Claude Opus 5.5; the model decides raw intelligence. For top quality add a Claude key and pick `claude-opus-5-5` (now the default model for a fresh Claude provider). What this version adds is the scaffolding that makes **any** model more useful:

- **Tools** (`server/lib/tools.js`): the model replies with a fenced block `tool:NAME` + JSON; the server runs it and feeds the result back, up to `tools.max_steps` rounds. Works with every provider (no native function-calling needed). Tools: calculator (own parser, no eval), datetime, web_search (DuckDuckGo HTML or your own SearXNG), fetch_url, read_file (piece by piece, so even huge text files can be read), remember. Each has an on/off switch in Admin -> Smart AI. The tool block is never shown; the page shows chips with results.
- **Network safety:** fetch_url/web_search resolve DNS, refuse private/loopback/link-local/metadata addresses, pin the connection to the checked IP (no DNS rebinding), re-check every redirect, cap size/time. `tools.allow_private_hosts` exists but is off and marked dangerous.
- **Memory:** the AI saves durable facts (`remember`); they are injected into later chats; users list/add/delete them in Settings. **Long-chat summaries:** old messages leaving the context window are folded into a stored summary (reset on edit/clear). **Deep mode** now does a real private planning pass (shown as "thinking"), then answers.
- **Rich answers:** tables, lists, quotes, headings, links (https only, `noopener`), all escaped first. HTML/SVG file cards get **Preview**: runs inside `/preview.html`, a sandboxed iframe with no network, no cookies and no access to the app (its own strict CSP; also in the Netlify `_headers`). Generated pages that load scripts from a CDN will not work there by design.
- Migration `006_agent.sql` runs automatically. Extra tokens: the tool instructions add roughly 350 tokens per chat; switch tools off in Admin to avoid it.
- Known limits: DuckDuckGo scraping can break or be rate-limited (SearXNG is more reliable); small models call tools less reliably; the AI cannot read PDFs/Office files through `read_file` (text formats only).

## v0.6.0 - every file type in, real Word/Excel/PDF out

- **Attach ANY file to a chat** (the old "not text, cannot attach" limit is gone; it came from a client-side text-only path). Every file is uploaded in chunks and `server/lib/extract.js` turns it into something the model can use:
  Word / Excel (all sheets, formulas, Thai) / PowerPoint (with speaker notes) / OpenDocument / EPUB / RTF; PDF (sent natively, with a best-effort text fallback for oversized ones); zip / tar / tar.gz / gz (file list + the readable files inside, README first); source code, logs, csv, json and any unknown extension by content sniffing (UTF-8, UTF-16, legacy Thai windows-874); images (png/jpg/gif/webp native, bmp/tiff/heic/avif converted with FFmpeg); **video** (FFmpeg: file info + sampled frames sent as images); audio (file info only); unknown binaries (type guess + printable strings).
  Limits: nothing is transcribed (no speech-to-text); scanned/encrypted PDFs and password-protected files cannot be read; 7z/rar are listed as binary; frames and conversions need FFmpeg on the server. Zip bombs and encrypted members are refused while reading.
- **Long files:** the model gets the first `ai.max_text_chars` characters and is told how to continue; the `read_file` tool now reads **any** of these formats (cached extraction, character offsets; plain text of any size by byte offset). Older turns keep only the file name plus a hint to call `read_file` again.
- **Any extension can be uploaded:** `upload.allow_all_ext` (default on) replaces the allow-list; only `upload.blocked_ext` (executables by default: exe bat cmd com scr msi ps1 vbs dll) is still refused, editable in Admin -> Uploads & space. Known types are still checked against their real content (spoof protection); unknown ones pass. An untouched old block list (which also blocked js/html/svg/sh/php/jar) is upgraded automatically. Files are always served as downloads, never run.
- **The AI can send real files:** `file:name.docx` (Markdown -> Word with headings, lists, tables, bold/italic), `file:name.xlsx` (CSV -> Excel; `--- Sheet: Name ---` for several sheets; `=SUM(...)` formulas), `file:name.pdf` (Markdown -> browser print dialog -> Save as PDF; Thai works), plus text files of any extension. Built in the browser with no libraries; the output was opened with python-docx and openpyxl to check it is valid. Not possible: PowerPoint, images, audio, video.
- Admin -> Uploads & space gained: allow every extension, blocked list, max characters per file, video frames, extraction switch.

## v0.7.0 - free hosting on Render with automatic cloud backup (see DEPLOY-RENDER-FREE.md)

- **Backup to any S3-compatible bucket** (Cloudflare R2, Backblaze B2 ...): the database is snapshotted, integrity-checked, gzipped and uploaded every `BACKUP_INTERVAL_MIN` (default 5) minutes when something changed, and once more on SIGTERM. On an empty disk the newest backup is restored **before** the site starts; a failed download aborts the start instead of booting empty and overwriting a good backup.
- **Uploaded files and payment slips** up to `BACKUP_FILE_MAX_MB` (25) each / `BACKUP_FILES_TOTAL_MB` (3000) overall are copied too and restored in the background after boot (S3 LIST added to the client). File rows whose file was never backed up are retired (`uploads.status='purged'`, slip path cleared) rather than left as broken downloads. `BACKUP_FILES=0` switches file backup off.
- **Stateless setup from environment variables** (`server/lib/bootstrap.js`): `APP_SECRET` (stable encryption key), `APP_SETTINGS`, `AI_KEY_<PROVIDER>`, `AI_PROVIDERS`, `PAYMENT_METHODS`, `TRUST_PROXY`, `COOKIE_SECURE`.
- **`/api/healthz`** (GET and HEAD, no login, no database) for UptimeRobot-style monitors. `render.yaml` is now the free-plan blueprint (no disk).
- Verified by a test that stops a real server process with SIGTERM, wipes its data folder, starts a new one and checks chats, settings, sealed AI keys, an uploaded file and the payment destination all come back.
- Note on provenance: `cloudbackup.js`, `s3.js` and `bootstrap.js` appeared in the project folder while this version was being prepared (not written in this session's edits); they were reviewed, one wrong setting key in them was fixed (`app.registration_mode`), and the file backup/restore and S3 LIST were added on top.
