// Chunked uploads, FFmpeg jobs (+SSE), tools catalogue, QR. (Chat lives in routes/ai.js.)
const fs = require('fs'), path = require('path');
const F = require('../lib/files'), A = require('../lib/auth'), J = require('../lib/jobs'), St = require('../lib/storage'), AV = require('../lib/av');
module.exports = app => {
  const { db, S, route, log, dataDir } = app;
  const primaryRoot = path.join(dataDir, 'uploads'), tmpRoot = path.join(dataDir, S.get('storage.tmp_dir'));
  // New files go to the secondary drive when enabled; older files keep the absolute path stored in the DB.
  app.uploadRoot = () => { const sec = S.get('storage.use_secondary') && S.get('storage.secondary_path'); return sec ? path.join(sec, 'uploads') : primaryRoot; };
  app.storageRoots = () => [primaryRoot, ...(S.get('storage.secondary_path') ? [path.join(S.get('storage.secondary_path'), 'uploads')] : [])];
  fs.mkdirSync(primaryRoot, { recursive: true }); fs.mkdirSync(tmpRoot, { recursive: true });
  const own = (c, id) => F.isId(id) && db.prepare('SELECT * FROM uploads WHERE id=? AND user_id=?').get(id, c.user.id);

  // ---- chunked, resumable uploads (hard cap 1 GiB) ----
  route('POST', '/api/uploads', { auth: 'user', rate: 'upload_init_per_min' }, async c => {
    if (!S.get('flag.upload')) return c.fail(403, 'uploads disabled');
    const b = await c.json(), name = F.sanitizeFilename(b.filename, S.get('upload.max_filename_len') || 120);
    const ext = path.extname(name).slice(1).toLowerCase();
    if ((!S.get('upload.allow_all_ext') && !S.get('upload.allowed_ext').includes(ext)) || (S.get('upload.blocked_ext') || []).includes(ext)) return c.fail(415, 'file type not allowed');
    if (S.get('upload.block_double_extensions') && F.hasDoubleExtension(name)) return c.fail(415, 'suspicious double extension');
    const chunkSize = S.get('upload.chunk_bytes'), err = F.validateInit({ size: b.size, chunkSize, maxBytes: S.get('upload.max_bytes') });
    if (err) return c.fail(err.startsWith('file exceeds') ? 413 : 400, err);
    try { if (St.diskWarning(app.uploadRoot().startsWith(primaryRoot) ? dataDir : S.get('storage.secondary_path'), S.get('storage.warn_free_percent'), S.get('storage.block_free_percent')).level === 'block') return c.fail(507, 'storage almost full'); } catch { /* statfs unsupported: do not block */ }
    // chunks AND the assembled file coexist briefly, so a big upload needs about twice its size free (turn off with upload.require_free_space)
    if (S.get('upload.require_free_space')) try { const free = St.diskInfo(app.uploadRoot().startsWith(primaryRoot) ? dataDir : S.get('storage.secondary_path')).free; if (free < b.size * 2 + 64 * 2 ** 20) return c.fail(507, `not enough free disk space: this file needs about ${Math.ceil(b.size * 2 / 2 ** 20)} MB free, ${Math.floor(free / 2 ** 20)} MB available`); } catch { /* statfs unsupported */ }
    const used = db.prepare("SELECT COALESCE(SUM(size),0) s FROM uploads WHERE user_id=? AND status NOT IN ('cancelled','purged','rejected','expired')").get(c.user.id).s;
    if (used + b.size > S.get('upload.per_user_quota_bytes')) return c.fail(413, 'quota exceeded');
    const id = F.newId(); db.prepare('INSERT INTO uploads(id,user_id,filename,size,chunk_size) VALUES(?,?,?,?,?)').run(id, c.user.id, name, b.size, chunkSize);
    fs.mkdirSync(path.join(tmpRoot, id), { recursive: true });
    c.send(201, { id, chunkSize, chunks: F.chunkCount(b.size, chunkSize) });
  });
  route('GET', '/api/uploads/:id', { auth: 'user' }, async c => {
    const u = own(c, c.params.id); if (!u) return c.fail(404, 'not found');
    const dir = path.join(tmpRoot, u.id), received = u.status === 'pending' && fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.part')).map(f => parseInt(f)) : [];
    c.send(200, { id: u.id, status: u.status, size: u.size, chunkSize: u.chunk_size, received });
  });
  route('PUT', '/api/uploads/:id/chunks/:index', { auth: 'user', rate: 'upload_chunk_per_min' }, async c => {
    const u = own(c, c.params.id); if (!u || u.status !== 'pending') return c.fail(404, 'no pending upload');
    const i = Number(c.params.index), want = F.expectedChunkLength(u.size, u.chunk_size, i); if (want < 0) return c.fail(400, 'chunk index out of range');
    const buf = await c.raw(want + 1); if (buf.length !== want) return c.fail(400, `chunk must be exactly ${want} bytes`);
    const given = c.req.headers['x-chunk-sha256'];
    if (given || S.get('upload.chunk_sha256_required')) { if (require('../lib/secure-store').sha256(buf) !== given) return c.fail(422, 'chunk checksum mismatch'); }
    const dir = path.join(tmpRoot, u.id), tmp = path.join(dir, `${i}.tmp`); fs.writeFileSync(tmp, buf); fs.renameSync(tmp, path.join(dir, `${i}.part`)); c.send(200, { ok: true, index: i });
  });
  route('POST', '/api/uploads/:id/complete', { auth: 'user' }, async c => {
    const u = own(c, c.params.id); if (!u || u.status !== 'pending') return c.fail(404, 'no pending upload');
    const n = F.chunkCount(u.size, u.chunk_size), dir = path.join(tmpRoot, u.id);
    for (let i = 0; i < n; i++) if (!fs.existsSync(path.join(dir, `${i}.part`))) return c.fail(409, `missing chunk ${i}`);
    const dest = F.safeJoin(app.uploadRoot(), u.id, u.filename); fs.mkdirSync(path.dirname(dest), { recursive: true });
    const sha = await F.assemble(dir, n, dest), st = fs.statSync(dest);
    if (st.size !== u.size) { fs.rmSync(path.dirname(dest), { recursive: true, force: true }); return c.fail(422, 'assembled size mismatch'); }
    if (S.get('upload.verify_magic_bytes')) { const m = F.verifyMagic(u.filename, await F.readHead(dest), S.get('upload.allow_all_ext')); if (!m.ok) { fs.rmSync(path.dirname(dest), { recursive: true, force: true }); db.prepare("UPDATE uploads SET status='rejected' WHERE id=?").run(u.id); return c.fail(415, m.reason); } }
    const av = await AV.scan(dest, S); if (!av.ok) { fs.rmSync(path.dirname(dest), { recursive: true, force: true }); db.prepare("UPDATE uploads SET status='rejected' WHERE id=?").run(u.id); log(c.user, 'upload_av_reject', u.filename, c.ip); return c.fail(422, av.reason); }
    fs.rmSync(dir, { recursive: true, force: true }); db.prepare("UPDATE uploads SET status='complete', sha256=?, path=?, scan=? WHERE id=?").run(sha, dest, av.skipped ? 'skipped' : 'clean', u.id);
    const extra = await app.afterComplete(u, dest); log(c.user, 'upload', `${u.filename} ${u.size}`, c.ip); c.send(200, { id: u.id, sha256: sha, size: st.size, ...extra });
  });
  route('DELETE', '/api/uploads/:id', { auth: 'user' }, async c => {
    const u = own(c, c.params.id); if (!u) return c.fail(404, 'not found');
    fs.rmSync(path.join(tmpRoot, u.id), { recursive: true, force: true }); if (u.path) fs.rmSync(path.dirname(u.path), { recursive: true, force: true });
    db.prepare("UPDATE uploads SET status='cancelled', path=NULL WHERE id=?").run(u.id); c.send(200, { ok: true });
  });
  app.cleanupUploads = () => { const cut = Math.floor(Date.now() / 1000) - S.get('upload.temp_ttl_hours') * 3600; for (const r of db.prepare("SELECT id FROM uploads WHERE status='pending' AND created_at<?").all(cut)) { fs.rmSync(path.join(tmpRoot, r.id), { recursive: true, force: true }); db.prepare("UPDATE uploads SET status='expired' WHERE id=?").run(r.id); } };

  // ---- video jobs ----
  route('POST', '/api/jobs', { auth: 'user', rate: 'job_per_hour' }, async c => {
    if (!S.get('flag.video_tools') || !S.get('ffmpeg.enabled')) return c.fail(403, 'video tools disabled');
    const b = await c.json(), up = own(c, b.upload_id); if (!up || up.status !== 'complete') return c.fail(404, 'upload not found');
    if (up.size > S.get('ffmpeg.max_input_bytes')) return c.fail(413, 'input too large');
    if (db.prepare("SELECT COUNT(*) n FROM jobs WHERE user_id=? AND status IN('queued','running')").get(c.user.id).n >= S.get('ffmpeg.max_queue_per_user')) return c.fail(429, 'too many active jobs');
    try { J.buildArgs(b.type, b.params || {}, 'x', 'y', S, b.type === 'subtitles' ? 'z' : null); } catch (e) { return c.fail(400, e.message); } // validate early
    const id = F.newId(); db.prepare('INSERT INTO jobs(id,user_id,type,params,input_upload) VALUES(?,?,?,?,?)').run(id, c.user.id, b.type, JSON.stringify(b.params || {}), up.id); c.send(201, { id });
  });
  route('GET', '/api/jobs', { auth: 'user' }, async c => c.send(200, db.prepare('SELECT id,type,status,progress,error,created_at FROM jobs WHERE user_id=? ORDER BY created_at DESC LIMIT 50').all(c.user.id)));
  route('GET', '/api/jobs/:id/events', { auth: 'user' }, async c => { // Server-Sent Events
    if (!F.isId(c.params.id)) return c.fail(404, 'not found');
    c.res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const tick = () => { const j = db.prepare('SELECT status,progress,error FROM jobs WHERE id=? AND user_id=?').get(c.params.id, c.user.id); if (!j) { c.res.end(); return true; } c.res.write(`data: ${JSON.stringify(j)}\n\n`); if (j.status === 'done' || j.status === 'failed') { c.res.end(); return true; } };
    if (tick()) return; const t = setInterval(() => { if (tick()) clearInterval(t); }, 500); c.req.on('close', () => clearInterval(t));
  });
  route('GET', '/api/jobs/:id/download', { auth: 'user' }, async c => {
    const j = F.isId(c.params.id) && db.prepare("SELECT * FROM jobs WHERE id=? AND user_id=? AND status='done'").get(c.params.id, c.user.id); if (!j || !j.output) return c.fail(404, 'not ready');
    if (!fs.existsSync(j.output)) return c.fail(410, 'output expired');
    let target = j.output;
    if (fs.statSync(j.output).isDirectory()) { // split jobs: list the parts, or download one with ?file=
      const files = fs.readdirSync(j.output).filter(f => fs.statSync(path.join(j.output, f)).isFile()).sort();
      if (!c.query.file) return c.send(200, { files });
      if (!files.includes(c.query.file)) return c.fail(404, 'no such file'); target = path.join(j.output, c.query.file);
    }
    c.res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${path.basename(target)}"` }); fs.createReadStream(target).pipe(c.res);
  });

  // ---- tools catalogue ----
  route('GET', '/api/tools', { auth: false }, async c => {
    if (!S.get('flag.tools_catalog')) return c.fail(403, 'disabled'); const q = require('../lib/community').ftsQuery(c.query.q || '');
    const hide = S.get('catalog.hide_down_tools') ? " AND t.status!='down'" : '', lim = S.get('catalog.page_size');
    const rows = q ? db.prepare(`SELECT t.* FROM tools_fts JOIN tools t ON t.id=tools_fts.rowid WHERE tools_fts MATCH ? ${hide} ORDER BY bm25(tools_fts) LIMIT ?`).all(q, lim)
      : db.prepare(`SELECT * FROM tools t WHERE 1=1 ${hide} ORDER BY name LIMIT ?`).all(lim);
    // Rows tied to a chat provider show THAT provider's live state (one health system, not two) and whether it can be used in chat here.
    const out = rows.map(t => { const p = t.provider_id ? app.providers.row(t.provider_id) : null; if (!p) return t; const st = app.providers.state(p); return { ...t, status: st === 'up' || st === 'degraded' ? 'up' : st === 'down' || st === 'maintenance' ? 'down' : t.status, state: st, pricing: p.pricing, in_chat: app.providers.available(p) && app.providers.usable(p) }; });
    c.send(200, hide ? out.filter(t => t.status !== 'down') : out);
  });
  route('GET', '/api/tools/:id/health', { auth: false }, async c => {
    const t = db.prepare('SELECT provider_id FROM tools WHERE id=?').get(+c.params.id), n = S.get('catalog.uptime_window');
    if (t && t.provider_id) return c.send(200, db.prepare('SELECT ts,NULL status_code,ms,ok FROM provider_health WHERE provider_id=? ORDER BY id DESC LIMIT ?').all(t.provider_id, n).reverse());
    c.send(200, db.prepare('SELECT ts,status_code,ms,ok FROM tool_health WHERE tool_id=? ORDER BY ts DESC LIMIT ?').all(+c.params.id, n).reverse());
  });
  route('POST', '/api/tools', { auth: 'editor' }, async c => {
    const b = await c.json(); if (b.requires_payment && !S.get('catalog.ALLOW_PAID_TOOLS')) return c.fail(422, 'only tools with a free tier are accepted (ALLOW_PAID_TOOLS is off)');
    if (!/^https:\/\//.test(b.url || '') || !b.name || !b.desc_en || !b.desc_th || !b.free_limits || !b.category) return c.fail(400, 'name, desc_en, desc_th, category, free_limits and https url required');
    try { const r = db.prepare('INSERT INTO tools(name,desc_en,desc_th,category,free_limits,url,health_url,requires_payment) VALUES(?,?,?,?,?,?,?,?)').run(b.name, b.desc_en, b.desc_th, b.category, b.free_limits, b.url, b.health_url || null, b.requires_payment ? 1 : 0); log(c.user, 'tool_create', b.name, c.ip); c.send(201, { id: Number(r.lastInsertRowid) }); } catch { c.fail(409, 'tool already exists'); }
  });
  route('DELETE', '/api/tools/:id', { auth: 'editor' }, async c => { db.prepare('DELETE FROM tools WHERE id=?').run(+c.params.id); c.send(200, { ok: true }); });
  async function check(t) { // plain HTTP status check: no API keys involved (provider-linked rows are checked by the AI status system instead)
    if (t.provider_id && app.providers.row(t.provider_id)) { const r = await require('../lib/status').checkOne(app, t.provider_id).catch(() => null); return { id: t.id, ok: !!(r && r.ok), code: 0, via: 'provider' }; }
    const t0 = Date.now(); let code = 0;
    try { const o = { redirect: 'follow', signal: AbortSignal.timeout(S.get('catalog.health_timeout_ms')), headers: { 'User-Agent': S.get('catalog.health_user_agent') } }; let r = await fetch(t.health_url || t.url, { method: 'HEAD', ...o }); if (r.status >= 400) r = await fetch(t.health_url || t.url, { method: 'GET', ...o }); code = r.status; } catch { code = 0; }
    const ok = code >= 200 && code < 400 ? 1 : 0; db.prepare('INSERT INTO tool_health(tool_id,status_code,ms,ok) VALUES(?,?,?,?)').run(t.id, code, Date.now() - t0, ok);
    const recent = db.prepare('SELECT ok FROM tool_health WHERE tool_id=? ORDER BY ts DESC, id DESC LIMIT ?').all(t.id, S.get('catalog.down_after_failures'));
    const down = recent.length >= S.get('catalog.down_after_failures') && recent.every(r => !r.ok);
    db.prepare('UPDATE tools SET status=?, last_checked=unixepoch() WHERE id=?').run(ok ? 'up' : down ? 'down' : 'degraded', t.id); return { id: t.id, ok: !!ok, code };
  }
  app.checkAllTools = async () => { for (const t of db.prepare('SELECT * FROM tools WHERE provider_id IS NULL').all()) await check(t); };
  route('POST', '/api/tools/:id/check', { auth: 'editor', rate: 'tool_health_per_hour' }, async c => { const t = db.prepare('SELECT * FROM tools WHERE id=?').get(+c.params.id); if (!t) return c.fail(404, 'not found'); c.send(200, await check(t)); });

  // ---- QR (SVG; ECC level H so a centre logo stays scannable). PNG export is done client-side from this SVG. ----
  route('GET', '/api/qr', { auth: false, rate: 'qr_per_min' }, async c => {
    if (!S.get('flag.qr_tools')) return c.fail(403, 'disabled'); const text = String(c.query.text || ''); if (!text || text.length > S.get('qr.max_text_len')) return c.fail(400, 'text required (max ' + S.get('qr.max_text_len') + ')');
    const hex = v => /^[0-9a-fA-F]{6}$/.test(v || '') ? '#' + v : null; let QR; try { QR = require('qrcode'); } catch { return c.fail(501, 'qrcode package not installed (npm install)'); }
    const svg = await QR.toString(text, { type: 'svg', errorCorrectionLevel: S.get('qr.ecc_level'), margin: S.get('qr.margin_modules'), color: { dark: hex(c.query.fg) || S.get('qr.default_fg'), light: hex(c.query.bg) || S.get('qr.default_bg') } });
    c.send(200, svg, 'image/svg+xml');
  });
};
