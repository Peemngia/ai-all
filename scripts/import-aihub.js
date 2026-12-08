#!/usr/bin/env node
// Import an old "AI Hub" (รันai) installation into this platform.
//   node scripts/import-aihub.js <folder-with-data.json | path/to/data.json> [--data-dir ./data] [--domain aihub.local] [--uploads <dir>] [--force]
// Imports: providers (API keys are re-encrypted), users (old passwords keep working and are upgraded on first login), chats,
// invite codes, shared chats, settings and the prompt log. Never modifies the source files.
// Not imported: files kept in the old storage (copy them again through "My files") and old sessions (everyone logs in again).
const fs = require('fs'), path = require('path'), crypto = require('crypto'), P = require('../server/lib/providers');

function importHub(app, src, { domain = 'aihub.local', uploads = '', log = () => {} } = {}) {
  const dataFile = fs.statSync(src).isDirectory() ? path.join(src, 'data.json') : src, root = path.dirname(dataFile), old = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  const { db, S, providers: prov } = app, sec = v => (v > 1e11 ? Math.floor(v / 1000) : Math.floor(v || 0)), rep = { users: 0, providers: 0, chats: 0, messages: 0, invites: 0, shares: 0, settings: 0, logs: 0, skipped: [] };
  const uid = new Map(); db.exec('BEGIN');
  try {
    for (const p of old.providers || []) { try { const seed = P.SEED.find(x => x[0] === p.id); let url = String(p.url || '').trim(); if (url && !/^https?:\/\//i.test(url)) url = /^[\w.-]+\.[a-z]{2,}(\/|$)/i.test(url) ? 'https://' + url : ''; if (!url && seed && p.type !== 'gemini') url = seed[3]; // repair scheme-less / empty URLs of known providers
      const d = { id: p.id, name: p.name, type: p.type, url, model: p.model || '', api_key: p.key || '', enabled: p.on !== false, admin_only: !!p.adm }; prov.save(d, { create: !prov.row(p.id) }); rep.providers++; } catch (e) { rep.skipped.push(`provider ${p.id}: ${e.message}`); } }

    for (const u of old.users || []) {
      const base = String(u.name || 'user').toLowerCase().replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, 40) || 'user', email = `${base}@${domain}`, ex = db.prepare('SELECT id FROM users WHERE email=?').get(email);
      if (ex) { uid.set(u.id, ex.id); rep.skipped.push(`user ${u.name}: already exists, reused`); continue; }
      const [salt, hash] = String(u.hash || '').split(':'), ph = salt && /^[0-9a-f]{64}$/.test(hash || '') ? `legacy$${salt}$${hash}` : 'x$' + crypto.randomBytes(16).toString('hex'); // unusable hash if the format is unknown
      const r = db.prepare('INSERT INTO users(email,name,pass_hash,role,banned,created_at,daily_quota,last_seen) VALUES(?,?,?,?,?,?,?,?)').run(email, String(u.name || base).slice(0, 80), ph, u.role === 'admin' ? 'admin' : 'user', u.banned ? 1 : 0, sec(u.created) || Math.floor(Date.now() / 1000), Number.isFinite(u.quota) ? u.quota : null, u.seen ? sec(u.seen) : null);
      uid.set(u.id, Number(r.lastInsertRowid)); rep.users++;
    }

    for (const [oldId, chats] of Object.entries(old.chats || {})) {
      const user = uid.get(oldId); if (!user) { rep.skipped.push(`chats of unknown user ${oldId}`); continue; }
      for (const ch of chats) {
        const cid = Number(db.prepare('INSERT INTO conversations(user_id,title,pinned,created_at,updated_at) VALUES(?,?,?,?,?)').run(user, String(ch.title || 'Imported').slice(0, 80), ch.pin ? 1 : 0, sec(ch.id) || Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000)).lastInsertRowid); rep.chats++;
        for (const m of ch.msgs || []) { if (m.role !== 'user' && m.role !== 'assistant') continue; const r = db.prepare('INSERT INTO messages(conversation_id,role,content,provider,model,grp,err) VALUES(?,?,?,?,?,?,?)').run(cid, m.role, String(m.content ?? '').slice(0, 800000), m.pid ? String(m.pid).slice(0, 40) : null, m.model ? String(m.model).slice(0, 120) : null, m.g != null ? String(m.g) : null, m.err ? String(m.err).slice(0, 500) : null); rep.messages++; if (m.role === 'user' && m.g == null) db.prepare('UPDATE messages SET grp=? WHERE id=?').run(String(r.lastInsertRowid), Number(r.lastInsertRowid)); }
      }
    }

    for (const i of old.invites || []) { if (db.prepare('INSERT OR IGNORE INTO invites(code,note,max_uses,uses,expires_at,created_at) VALUES(?,?,?,?,?,?)').run(String(i.code), String(i.note || '').slice(0, 60), i.max || 0, i.uses || 0, i.exp ? sec(i.exp) : null, sec(i.t) || Math.floor(Date.now() / 1000)).changes) rep.invites++; }
    for (const [id, s] of Object.entries(old.shares || {})) {
      const user = uid.get(s.uid); if (!user || !/^[a-f0-9]{12}$/.test(id)) { rep.skipped.push(`share ${id}`); continue; }
      const body = (s.m || []).map(x => ({ r: (x.r ?? x.role) === 'u' || x.role === 'user' ? 'u' : 'a', c: String(x.c ?? x.content ?? ''), p: String(x.p ?? x.provider ?? '') }));
      if (db.prepare('INSERT OR IGNORE INTO shares(id,user_id,title,body,created_at) VALUES(?,?,?,?,?)').run(id, user, String(s.title || 'Shared chat').slice(0, 80), JSON.stringify(body), sec(s.t) || Math.floor(Date.now() / 1000)).changes) rep.shares++;
    }

    const st = old.settings || {}, fc = old.fcfg || {}, list = s => String(s || '').split(/[\s,;]+/).map(x => x.replace(/^\./, '').toLowerCase()).filter(Boolean);
    const map = [['app.registration_mode', st.reg], ['ai.daily_quota', st.quota], ['app.notice', st.notice], ['ai.allow_attachments', st.upl], ['app.name', st.site], ['app.terms_text', st.terms], ['rate.chat_per_min', st.rpm], ['ai.keep_logs', st.keepLogs], ['ai.keep_files', st.keepFiles], ['ai.retention_days', st.days], ['app.maintenance_mode', st.maint], ['app.public_base_url', st.pub],
      ['upload.max_bytes', fc.maxMB && fc.maxMB * 1048576], ['upload.per_user_quota_bytes', fc.quotaMB && fc.quotaMB * 1048576], ['upload.allowed_ext', fc.allow && list(fc.allow)], ['upload.blocked_ext', fc.block && list(fc.block)], ['files.versions_keep', fc.versions], ['files.trash_days', fc.trashDays]];
    for (const [k, v] of map) { if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) continue; try { S.set(k, v); rep.settings++; } catch (e) { rep.skipped.push(`setting ${k}: ${e.message}`); } }

    const lf = path.join(root, 'logs.jsonl'), keepDir = path.join(app.dataDir, 'ai-attachments');
    if (fs.existsSync(lf)) for (const line of fs.readFileSync(lf, 'utf8').split('\n')) {
      if (!line.trim()) continue; let o; try { o = JSON.parse(line); } catch { continue; }
      const atts = (Array.isArray(o.att) ? o.att : []).map(a => { const name = String(a.n || a.name || 'file'), fp = uploads && (a.f || a.file) ? path.join(uploads, path.basename(String(a.f || a.file))) : ''; let ref = null; if (fp && fs.existsSync(fp)) { const buf = fs.readFileSync(fp), sha = crypto.createHash('sha256').update(buf).digest('hex'); ref = `${sha}.${path.extname(name).slice(1).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'bin'}`; fs.mkdirSync(keepDir, { recursive: true }); fs.writeFileSync(path.join(keepDir, ref), buf); } return { name, size: a.s || a.size || 0, ref }; });
      db.prepare('INSERT OR IGNORE INTO ai_log(id,ts,user_id,user_name,ip,provider,model,ok,ms,chars,err,system,prompt,reply,attachments) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(String(o.id || crypto.randomBytes(5).toString('hex')), sec(o.t), uid.get(o.uid) ?? null, String(o.user || ''), o.ip || null, String(o.ai || 'unknown'), o.model || null, o.ok ? 1 : 0, o.ms || 0, o.ch || 0, o.err || null, o.sys || null, o.prompt ?? null, o.reply ?? null, atts.length ? JSON.stringify(atts) : null); rep.logs++;
    }
    if ((old.files || []).length) rep.skipped.push(`${old.files.length} files in the old storage were not imported (upload them again via My files)`);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  prov.modelCache.clear(); log(rep); return rep;
}

module.exports = { importHub };
if (require.main === module) {
  const a = process.argv.slice(2), opt = (n, d = '') => { const i = a.indexOf('--' + n); return i >= 0 ? a[i + 1] : d; }, src = a.find((x, i) => !x.startsWith('--') && !['--data-dir', '--domain', '--uploads'].includes(a[i - 1]));
  if (!src) { console.error('usage: node scripts/import-aihub.js <folder|data.json> [--data-dir ./data] [--domain aihub.local] [--uploads <dir>] [--force]'); process.exit(2); }
  const dataDir = path.resolve(opt('data-dir', process.env.DATA_DIR || './data')), mark = path.join(dataDir, '.aihub-imported');
  if (fs.existsSync(mark) && !a.includes('--force')) { console.error(`Already imported on ${fs.readFileSync(mark, 'utf8')}. Use --force to import again (chats and logs would be duplicated).`); process.exit(1); }
  const { createApp } = require('../server/app'), app = createApp({ dataDir });
  const rep = importHub(app, path.resolve(src), { domain: opt('domain', 'aihub.local'), uploads: opt('uploads') && path.resolve(opt('uploads')) });
  fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(mark, new Date().toISOString());
  console.log(JSON.stringify(rep, null, 2)); console.log(`\nDone. Imported users sign in as <old name>@${opt('domain', 'aihub.local')} with their old password.`); process.exit(0);
}
