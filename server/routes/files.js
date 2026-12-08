// Phase 1: file manager (list / safe download / zip preview+extract+create), trash, versions, storage admin.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const F = require('../lib/files'), Z = require('../lib/zip'), St = require('../lib/storage'), Sg = require('../lib/signed');
// Types we are willing to label on download; everything else is served as an opaque attachment.
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', csv: 'text/csv; charset=utf-8', srt: 'text/plain; charset=utf-8', vtt: 'text/plain; charset=utf-8', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', zip: 'application/zip' };
const ZIPLIKE = new Set(['zip', 'docx', 'xlsx']);
module.exports = app => {
  const { db, S, route, log } = app;
  const real = p => { try { return fs.realpathSync(p); } catch { return null; } };
  // Defence in depth: a stored path must still live inside a configured storage root (also when roots are symlinks/junctions).
  const inRoots = p => { const rp = real(p); return !!rp && app.storageRoots().some(r => { const rr = real(r); return rr && rp.startsWith(rr + path.sep); }); };
  app.inRoots = inRoots;
  const mine = (c, id, { trashed = false } = {}) => F.isId(id) && db.prepare(`SELECT * FROM uploads WHERE id=? AND user_id=? AND status='complete' AND deleted_at IS ${trashed ? 'NOT ' : ''}NULL`).get(id, c.user.id);
  const rmFile = u => { if (u.path && inRoots(u.path)) fs.rmSync(path.dirname(u.path), { recursive: true, force: true }); db.prepare("UPDATE uploads SET status='purged', path=NULL, extract_dir=NULL WHERE id=?").run(u.id); };
  const ext = n => path.extname(n).slice(1).toLowerCase();
  const attach = n => { const ascii = n.replace(/[^\x20-\x7e]|["\;]/g, '_'); return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(n).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase())}`; };
  const listDir = (dir, rel = '') => fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap(e => e.isDirectory() ? listDir(dir, path.join(rel, e.name)) : e.isFile() ? [path.join(rel, e.name).split(path.sep).join('/')] : []);

  // ---- listing ----
  route('GET', '/api/files', { auth: 'user' }, async c => {
    const trash = c.query.trash === '1', q = String(c.query.q || '').trim().toLowerCase(), order = { new: 'created_at DESC, rowid DESC', name: 'filename COLLATE NOCASE', size: 'size DESC' }[c.query.sort] || 'created_at DESC, rowid DESC';
    const rows = db.prepare(`SELECT id,filename,size,created_at,deleted_at,sha256,scan,extract_dir IS NOT NULL AS extracted,(SELECT COUNT(*) FROM uploads v WHERE v.user_id=u.user_id AND v.filename=u.filename AND v.status='complete' AND v.id!=u.id AND v.superseded_by IS NOT NULL) AS versions FROM uploads u WHERE user_id=? AND status='complete' AND deleted_at IS ${trash ? 'NOT ' : ''}NULL AND superseded_by IS NULL ORDER BY ${order} LIMIT 1000`).all(c.user.id);
    c.send(200, rows.filter(r => !q || r.filename.toLowerCase().includes(q)).map(r => ({ ...r, extracted: !!r.extracted, purge_at: r.deleted_at ? r.deleted_at + S.get('files.trash_days') * 86400 : null })));
  });

  // ---- safe download: owner check, stored-path containment, magic bytes re-verified at serve time, HTTP Range, optional inline preview ----
  const SAFE_INLINE = /^(image\/(png|jpeg|gif|webp)|application\/pdf|text\/plain)/;
  async function serve(c, u, { inline = false } = {}) {
    if (!u || !u.path || !inRoots(u.path)) return c.fail(404, 'not found');
    if (S.get('upload.verify_magic_bytes')) { const m = F.verifyMagic(u.filename, await F.readHead(u.path), S.get('upload.allow_all_ext')); if (!m.ok) return c.fail(415, m.reason); }
    const size = fs.statSync(u.path).size, mt = MIME[ext(u.filename)] || 'application/octet-stream', show = inline && S.get('files.inline_preview') && SAFE_INLINE.test(mt);
    let a = 0, b = size - 1, code = 200; const r = /^bytes=(\d*)-(\d*)$/.exec(c.req.headers.range || '');
    if (r && size && (r[1] !== '' || r[2] !== '')) { if (r[1] === '') { a = Math.max(0, size - +r[2]); } else { a = +r[1]; if (r[2] !== '') b = Math.min(+r[2], size - 1); } if (a > b || a >= size) { c.res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return c.res.end(); } code = 206; }
    c.res.writeHead(code, { 'Content-Type': mt, 'Content-Length': size ? b - a + 1 : 0, 'Accept-Ranges': 'bytes', 'Content-Disposition': show ? attach(u.filename).replace('attachment', 'inline') : attach(u.filename), 'Cache-Control': 'private, no-store', 'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox", ...(code === 206 ? { 'Content-Range': `bytes ${a}-${b}/${size}` } : {}) });
    if (!size) return c.res.end(); const rs = fs.createReadStream(u.path, { start: a, end: b }); rs.on('error', () => c.res.destroy()); rs.pipe(c.res);
  }
  route('GET', '/api/files/:id/download', { auth: 'user' }, async c => serve(c, mine(c, c.params.id), { inline: c.query.inline === '1' }));
  // Short-lived signed link (default 60 s): works without cookies, e.g. for a new tab, curl or an <img> in a shared context.
  route('POST', '/api/files/:id/link', { auth: 'user' }, async c => {
    const u = mine(c, c.params.id); if (!u) return c.fail(404, 'not found'); const b = await c.json(), ttl = S.get('files.signed_link_ttl_sec');
    c.send(200, { url: '/dl/' + Sg.sign(app.key, { f: u.id, u: c.user.id, i: b.inline ? 1 : 0 }, ttl), expires_in: ttl });
  });
  app.web('/dl/', async c => {
    const o = Sg.verify(app.key, c.url.pathname.slice(4)); if (!o) { c.res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); return c.res.end('link expired or invalid'); }
    const u = F.isId(o.f) && db.prepare("SELECT * FROM uploads WHERE id=? AND user_id=? AND status='complete' AND deleted_at IS NULL").get(o.f, o.u); return serve(c, u, { inline: !!o.i });
  });
  route('PATCH', '/api/files/:id', { auth: 'user' }, async c => { // rename (same file kind only, so the magic-byte check keeps passing)
    if (!S.get('files.allow_rename')) return c.fail(403, 'rename disabled'); const u = mine(c, c.params.id); if (!u) return c.fail(404, 'not found'); const b = await c.json(), name = F.sanitizeFilename(b.filename, S.get('upload.max_filename_len') || 120), e = ext(name);
    if ((!S.get('upload.allow_all_ext') && !S.get('upload.allowed_ext').includes(e)) || (S.get('upload.blocked_ext') || []).includes(e) || (S.get('upload.block_double_extensions') && F.hasDoubleExtension(name))) return c.fail(415, 'file type not allowed');
    if (F.EXT_KIND[e] !== F.EXT_KIND[ext(u.filename)]) return c.fail(415, 'extension must stay the same kind of file');
    db.prepare('UPDATE uploads SET filename=? WHERE id=?').run(name, u.id); log(c.user, 'file_rename', `${u.filename} -> ${name}`, c.ip); c.send(200, { ok: true, filename: name });
  });

  // ---- zip: preview without extracting, extract, folder listing ----
  const zipOf = (c, o) => { const u = mine(c, c.params.id); return u && ZIPLIKE.has(ext(u.filename)) && u.path && inRoots(u.path) ? u : null; };
  route('GET', '/api/files/:id/zip-preview', { auth: 'user' }, async c => {
    const u = zipOf(c); if (!u) return c.fail(404, 'not a zip file');
    try { const entries = Z.listZip(u.path, { maxEntries: S.get('zip.max_entries') }); c.send(200, { entries, total: entries.length, size: entries.reduce((a, e) => a + e.size, 0) }); } catch (e) { c.fail(e.status || 422, e.message); }
  });
  async function extract(user, u) {
    const used = db.prepare("SELECT COALESCE(SUM(size),0) s FROM uploads WHERE user_id=? AND status NOT IN ('cancelled','purged','rejected','expired')").get(user.id).s;
    const dir = path.join(path.dirname(u.path), 'extracted'); fs.rmSync(dir, { recursive: true, force: true });
    const budget = Math.min(S.get('zip.max_extract_bytes'), Math.max(0, S.get('upload.per_user_quota_bytes') - used));
    try { const rep = await Z.extractZip(u.path, dir, { maxEntries: S.get('zip.max_entries'), maxTotalBytes: budget, maxRatio: S.get('zip.max_ratio'), blockedExt: S.get('upload.blocked_ext') || [] }); db.prepare('UPDATE uploads SET extract_dir=? WHERE id=?').run(dir, u.id); return rep; }
    catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
  }
  route('POST', '/api/files/:id/extract', { auth: 'user', rate: 'upload_init_per_min' }, async c => {
    const u = zipOf(c); if (!u) return c.fail(404, 'not a zip file');
    try { const rep = await extract(c.user, u); log(c.user, 'zip_extract', `${u.filename} ${rep.files}`, c.ip); c.send(200, rep); } catch (e) { c.fail(e.status || 422, e.message); }
  });
  route('GET', '/api/files/:id/folder', { auth: 'user' }, async c => {
    const u = mine(c, c.params.id); if (!u || !u.extract_dir || !inRoots(u.extract_dir)) return c.fail(404, 'no extracted folder');
    c.send(200, { files: listDir(u.extract_dir).map(f => ({ name: f, size: fs.statSync(path.join(u.extract_dir, f)).size })) });
  });
  // Files or extracted folders -> one streamed zip.  GET so a plain <a download> works.  ?ids=a,b&folders=c
  route('GET', '/api/files/zip', { auth: 'user', rate: 'job_per_hour' }, async c => {
    const ids = String(c.query.ids || '').split(',').filter(Boolean), fids = String(c.query.folders || '').split(',').filter(Boolean), entries = [], seen = new Set();
    const uniq = n => { let k = n, i = 1; while (seen.has(k)) k = n.replace(/(\.[^./]*)?$/, m => ` (${i++})${m}`); seen.add(k); return k; };
    for (const id of ids) { const u = mine(c, id); if (!u || !u.path || !inRoots(u.path)) return c.fail(404, 'file not found'); entries.push({ name: uniq(u.filename), file: u.path }); }
    for (const id of fids) { const u = mine(c, id); if (!u || !u.extract_dir || !inRoots(u.extract_dir)) return c.fail(404, 'folder not found'); const base = u.filename.replace(/\.[^.]+$/, ''); for (const f of listDir(u.extract_dir)) entries.push({ name: uniq(`${base}/${f}`), file: path.join(u.extract_dir, f) }); }
    if (!entries.length) return c.fail(400, 'nothing selected'); if (entries.length > S.get('files.zip_download_max_files')) return c.fail(413, 'too many files');
    c.res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': attach('download.zip'), 'Cache-Control': 'private, no-store' });
    try { await Z.writeZip(entries, c.res); c.res.end(); } catch (e) { c.res.destroy(); }
  });

  // ---- trash ----
  route('DELETE', '/api/files/:id', { auth: 'user' }, async c => {
    const u = mine(c, c.params.id); if (!u) return c.fail(404, 'not found');
    if (!S.get('files.trash_enabled')) { rmFile(u); log(c.user, 'file_delete', u.filename, c.ip); return c.send(200, { ok: true, purged: true }); }
    db.prepare('UPDATE uploads SET deleted_at=unixepoch() WHERE id=?').run(u.id); log(c.user, 'file_trash', u.filename, c.ip); c.send(200, { ok: true, purge_days: S.get('files.trash_days') });
  });
  route('POST', '/api/files/:id/restore', { auth: 'user' }, async c => { const u = mine(c, c.params.id, { trashed: true }); if (!u) return c.fail(404, 'not in trash'); db.prepare('UPDATE uploads SET deleted_at=NULL WHERE id=?').run(u.id); log(c.user, 'file_restore', u.filename, c.ip); c.send(200, { ok: true }); });
  route('DELETE', '/api/files/:id/purge', { auth: 'user' }, async c => { const u = mine(c, c.params.id, { trashed: true }); if (!u) return c.fail(404, 'not in trash'); rmFile(u); log(c.user, 'file_purge', u.filename, c.ip); c.send(200, { ok: true }); });
  route('POST', '/api/files/trash/empty', { auth: 'user' }, async c => { const rows = db.prepare("SELECT * FROM uploads WHERE user_id=? AND status='complete' AND deleted_at IS NOT NULL").all(c.user.id); rows.forEach(rmFile); c.send(200, { purged: rows.length }); });
  app.purgeTrash = () => { // run hourly: permanently delete what has sat in the trash longer than files.trash_days
    const cut = Math.floor(Date.now() / 1000) - S.get('files.trash_days') * 86400, rows = db.prepare("SELECT * FROM uploads WHERE status='complete' AND deleted_at IS NOT NULL AND deleted_at<=?").all(cut); rows.forEach(rmFile); return rows.length;
  };

  // ---- versions (optional): a newer upload with the same filename supersedes the previous one; keep the last N ----
  route('GET', '/api/files/:id/versions', { auth: 'user' }, async c => {
    const u = mine(c, c.params.id) || mine(c, c.params.id, { trashed: true }); if (!u) return c.fail(404, 'not found');
    c.send(200, db.prepare("SELECT id,size,sha256,created_at,superseded_by IS NULL AS current FROM uploads WHERE user_id=? AND filename=? AND status='complete' AND deleted_at IS NULL ORDER BY created_at DESC, rowid DESC").all(c.user.id, u.filename).map(r => ({ ...r, current: !!r.current })));
  });
  route('POST', '/api/files/:id/make-current', { auth: 'user' }, async c => {
    const u = mine(c, c.params.id); if (!u) return c.fail(404, 'not found');
    db.exec('BEGIN'); try { db.prepare("UPDATE uploads SET superseded_by=? WHERE user_id=? AND filename=? AND status='complete' AND id!=? AND superseded_by IS NULL").run(u.id, c.user.id, u.filename, u.id); db.prepare('UPDATE uploads SET superseded_by=NULL WHERE id=?').run(u.id); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
    c.send(200, { ok: true });
  });
  // Called by the upload route once a file is assembled, scanned and recorded.
  app.afterComplete = async (u, dest) => {
    const out = {};
    if (S.get('files.versioning_enabled')) {
      db.prepare("UPDATE uploads SET superseded_by=? WHERE user_id=? AND filename=? AND status='complete' AND id!=? AND superseded_by IS NULL AND deleted_at IS NULL").run(u.id, u.user_id, u.filename, u.id);
      const old = db.prepare("SELECT * FROM uploads WHERE user_id=? AND filename=? AND status='complete' AND superseded_by IS NOT NULL ORDER BY created_at DESC, rowid DESC").all(u.user_id, u.filename).slice(Math.max(0, S.get('files.versions_keep') - 1)) // N counts the current version too;
      old.forEach(rmFile); out.versions_pruned = old.length;
    }
    if (S.get('files.auto_extract_zip') && ext(u.filename) === 'zip') { try { out.extracted = await extract({ id: u.user_id }, { ...u, path: dest }); } catch (e) { out.extract_error = e.message; } }
    return out;
  };

  // ---- storage admin ----
  const roots = () => [{ role: 'primary', dir: path.join(app.dataDir, 'uploads') }, ...(S.get('storage.secondary_path') ? [{ role: 'secondary', dir: path.join(S.get('storage.secondary_path'), 'uploads') }] : [])];
  const report = () => roots().map(r => { fs.mkdirSync(r.dir, { recursive: true }); return { role: r.role, active: r.dir === app.uploadRoot(), health: St.health(r.dir, S.get('storage.warn_free_percent'), S.get('storage.block_free_percent')), usage: St.usage(r.dir) }; });
  route('GET', '/api/admin/storage', { auth: 'viewer' }, async c => c.send(200, { locations: report(), warn_free_percent: S.get('storage.warn_free_percent'), block_free_percent: S.get('storage.block_free_percent') }));
  route('GET', '/api/admin/storage/health', { auth: 'viewer' }, async c => { const r = report(); c.send(200, { ok: r.every(x => x.health.ok), locations: r.map(x => ({ role: x.role, ...x.health })) }); });
  try { for (const r of report()) if (!r.health.ok) console.warn(`[storage] ${r.role}: ${r.health.problems.join('; ') || 'unhealthy'} (${r.health.path})`); } catch (e) { console.warn('[storage] startup health check failed:', e.message); }
  // Migration wizard: runs in the background, the UI polls for progress. One at a time.
  const jobs = new Map();
  route('POST', '/api/admin/storage/migrate', { auth: 'super_admin' }, async c => {
    const b = await c.json(); if (!b.target || !path.isAbsolute(b.target)) return c.fail(400, 'absolute target path required');
    if ([...jobs.values()].some(j => j.state === 'running')) return c.fail(409, 'a migration is already running');
    const id = crypto.randomBytes(8).toString('hex'), j = { id, state: 'running', done: 0, total: 0, bytes: 0, totalBytes: 0, phase: 'copy', file: '', started: Date.now() }; jobs.set(id, j);
    St.migrate(path.join(app.dataDir, 'uploads'), path.join(b.target, 'uploads'), { keepBackup: S.get('storage.migration_keep_backup'), onProgress: (n, total, rel, x = {}) => Object.assign(j, { done: n, total, file: rel, bytes: x.bytes || 0, totalBytes: x.totalBytes || 0, phase: x.phase || 'copy' }) })
      .then(rep => { Object.assign(j, { state: 'done', report: rep }); log(c.user, 'storage_migrate', b.target, c.ip); })
      .catch(e => { Object.assign(j, { state: 'failed', error: e.message }); log(c.user, 'storage_migrate_failed', e.message, c.ip); });
    c.send(202, { id });
  });
  route('GET', '/api/admin/storage/migrate/:id', { auth: 'super_admin' }, async c => { const j = jobs.get(c.params.id); j ? c.send(200, j) : c.fail(404, 'unknown migration'); });
};
