// Live AI status (public page + admin controls) and per-model rules.
const ST = require('../lib/status'), P = require('../lib/providers');
const E = (status, message) => Object.assign(new Error(message), { status });

module.exports = app => {
  const { db, S, route, log } = app, prov = app.providers, guard = fn => async c => { try { return await fn(c); } catch (e) { if (e.status) return c.fail(e.status, e.message); throw e; } };
  app.status = { lastRun: 0, running: false };
  app.checkProviders = async () => { if (app.status.running) return []; app.status.running = true; try { return await ST.checkAll(app); } finally { app.status.running = false; } };

  // Public: which AI can I use right now? (names + state + price tag only; raw upstream errors are admin-only)
  route('GET', '/api/status', { auth: false, rate: 'status_per_min' }, async c => {
    if (!S.get('flag.status_page')) return c.fail(403, 'disabled'); if (!S.get('status.public') && !c.user) return c.fail(401, 'login required');
    c.send(200, ST.snapshot(app, c.user ? c.user.role : 'guest'));
  });

  route('POST', '/api/admin/providers/check-all', { auth: 'admin', rate: 'admin_per_min' }, async c => { const r = await app.checkProviders(); log(c.user, 'providers_check_all', `${r.length} providers`, c.ip); c.send(200, { checked: r.length, ...ST.snapshot(app, c.user.role) }); });
  route('POST', '/api/admin/providers/:id/check', { auth: 'admin', rate: 'admin_per_min' }, guard(async c => {
    const p = prov.row(c.params.id); if (!p) throw E(404, 'no such provider'); const r = await ST.checkOne(app, p.id); c.send(200, { result: r, provider: prov.forAdmin(prov.row(p.id)) });
  }));
  route('GET', '/api/admin/providers/:id/health', { auth: 'viewer' }, async c => c.send(200, db.prepare('SELECT ts,ok,ms,models,err FROM provider_health WHERE provider_id=? ORDER BY id DESC LIMIT ?').all(c.params.id, Math.min(+c.query.limit || 100, 500))));

  // Model rules: label a model free/limited/paid and/or hide it from non-admins (cost control). Applies to the picker AND to /api/chat.
  route('GET', '/api/admin/providers/:id/models', { auth: 'viewer' }, guard(async c => {
    const p = prov.row(c.params.id); if (!p) throw E(404, 'no such provider'); const v = await prov.models(p), rules = prov.rules(p.id), names = [...new Set([...v.list, ...Object.keys(rules)])].sort();
    c.send(200, { live: v.live, note: v.note, provider_pricing: p.pricing, models: names.map(m => ({ model: m, auto: P.modelPricing(p, m, { apiFree: v.api_free }), rule: (rules[m] || {}).pricing || '', hidden: !!(rules[m] || {}).hidden, listed: v.list.includes(m) })) });
  }));
  route('PUT', '/api/admin/providers/:id/models', { auth: 'admin', rate: 'admin_per_min' }, guard(async c => {
    const p = prov.row(c.params.id); if (!p || p.id === 'default') throw E(404, 'no such provider'); const b = await c.json(); if (!Array.isArray(b.rules) || b.rules.length > 2000) throw E(400, 'rules[] required');
    const up = db.prepare("INSERT INTO model_rules(provider_id,model,pricing,hidden) VALUES(?,?,?,?) ON CONFLICT(provider_id,model) DO UPDATE SET pricing=excluded.pricing,hidden=excluded.hidden"), del = db.prepare('DELETE FROM model_rules WHERE provider_id=? AND model=?'); let n = 0;
    db.exec('BEGIN'); try { for (const r of b.rules) { const m = P.cleanModel(r.model), pr = ['free', 'limited', 'paid'].includes(r.pricing) ? r.pricing : ''; if (!m) continue; if (!pr && !r.hidden) del.run(p.id, m); else up.run(p.id, m, pr, r.hidden ? 1 : 0); n++; } db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
    log(c.user, 'model_rules', `${p.id} ${n} rules`, c.ip); c.send(200, { updated: n });
  }));

  route('POST', '/api/admin/backup-now', { auth: 'super_admin', rate: 'admin_per_min' }, async c => { if (!app.cloudBackup || !app.cloudBackup.state.configured) return c.fail(400, 'cloud backup is not configured (BACKUP_S3_* environment variables)'); const st = await app.cloudBackup.run({ force: true }); log(c.user, 'backup_now', st.lastError ? 'failed' : 'ok', c.ip); c.send(st.lastError ? 502 : 200, { ...st }); });

  // ---- liveness for UptimeRobot & friends (/api/healthz): tiny, no login, no database; HEAD works too ----
  for (const m of ['GET', 'HEAD']) route(m, '/api/healthz', { auth: false }, async c => c.send(200, { ok: true, uptime_sec: Math.round(process.uptime()) }));

  // ---- AI answer ratings (thumbs) -> which provider/model people are happy with ----
  route('GET', '/api/admin/answer-feedback', { auth: 'viewer' }, async c => {
    const sum = db.prepare("SELECT provider,model,SUM(rating=1) up,SUM(rating=-1) down FROM message_feedback GROUP BY provider,model ORDER BY (SUM(rating=1)+SUM(rating=-1)) DESC LIMIT 100").all();
    const rows = db.prepare("SELECT f.message_id,f.rating,f.comment,f.provider,f.model,f.created_at,u.email,substr(m.content,1,300) answer FROM message_feedback f JOIN users u ON u.id=f.user_id JOIN messages m ON m.id=f.message_id WHERE (?='' OR f.rating=?) ORDER BY f.created_at DESC LIMIT 200").all(c.query.rating || '', +c.query.rating || 0);
    c.send(200, { summary: sum.map(r => ({ ...r, up: r.up || 0, down: r.down || 0 })), rows });
  });

  // ---- diagnostics: is everything this app can do actually available on this machine? ----
  route('GET', '/api/admin/diagnostics', { auth: 'viewer' }, async c => {
    const fs = require('fs'), os = require('os'), cp = require('child_process'), has = m => { try { require.resolve(m); return true; } catch { return false; } };
    const bin = n => { try { const r = cp.spawnSync(n, ['-version'], { timeout: 4000 }); return r.status === 0; } catch { return false; } };
    let disk = null; try { const st = fs.statfsSync(app.dataDir); disk = { free: st.bavail * st.bsize, total: st.blocks * st.bsize }; } catch { /* old Node */ }
    const dir = (p) => { let n = 0; const walk = d => { try { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = require('path').join(d, e.name); if (e.isDirectory()) walk(f); else n += fs.statSync(f).size; } } catch { /* ignore */ } }; walk(p); return n; };
    const usable = prov.all().filter(p => prov.usable(p)).length, bk = app.cloudBackup && app.cloudBackup.state;
    const checks = [
      { id: 'node', ok: +process.versions.node.split('.')[0] >= 22, detail: process.version },
      { id: 'database', ok: true, detail: `${db.prepare('SELECT COUNT(*) n FROM users').get().n} users, ${db.prepare('SELECT COUNT(*) n FROM conversations').get().n} chats` },
      { id: 'ai_provider', ok: usable > 0, detail: `${usable} usable provider(s)` },
      { id: 'ffmpeg', ok: bin('ffmpeg'), detail: 'video trim/split/scene detection' }, { id: 'qrcode', ok: has('qrcode'), detail: 'QR generator (npm install qrcode)' }, { id: 'jsqr', ok: has('jsqr'), detail: 'QR scanner (npm install jsqr)' },
      { id: 'tesseract', optional: true, ok: has('tesseract.js'), detail: 'OCR for images (optional)' }, { id: 'nodemailer', optional: true, ok: has('nodemailer'), detail: 'email (optional)' },
      { id: 'payment', ok: !!db.prepare('SELECT 1 FROM payment_methods WHERE enabled=1').get(), detail: 'at least one donation destination enabled' },
      { id: 'disk', ok: !disk || disk.free / disk.total > S.get('storage.block_free_percent') / 100, detail: disk ? `${Math.round(disk.free / 2 ** 30 * 10) / 10} GB free of ${Math.round(disk.total / 2 ** 30 * 10) / 10} GB` : 'unknown' },
      { id: 'backup', optional: true, ok: !!(bk && bk.configured && bk.lastOk && !bk.lastError), detail: !bk || !bk.configured ? 'not configured (only needed on hosts with a temporary disk, e.g. Render free)' : bk.lastError ? 'last backup FAILED: ' + bk.lastError : bk.lastOk ? 'last backup ' + new Date(bk.lastOk).toISOString() + ' (' + Math.round(bk.lastBytes / 1024) + ' KB)' : 'waiting for the first backup' },
      { id: 'https', ok: !!S.get('security.cookie_secure') || /^(127\.|::1|localhost)/.test(String(c.req.headers.host || '')), detail: 'cookies marked Secure when served over HTTPS' }];
    c.send(200, { version: require('../../package.json').version, uptime_sec: Math.round(process.uptime()), platform: `${os.platform()} ${os.arch()}`, memory_mb: Math.round(process.memoryUsage().rss / 2 ** 20), data_bytes: dir(app.dataDir), upload_limit: S.get('upload.max_bytes'), user_quota: S.get('upload.per_user_quota_bytes'), disk, checks });
  });
};
