const fs = require('fs'), path = require('path');
const { encrypt, decrypt, sha256 } = require('./secure-store');
const { verifyMagic } = require('./files');
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Monochrome public "thank-you" card: shows nothing from the original slip.
function renderCard({ amount, date, ref, lang = 'th', showAmount = true, showDate = true }) {
  const t = lang === 'th' ? { h: 'ขอบคุณที่สนับสนุน', a: 'จำนวน', d: 'วันที่' } : { h: 'Thank you for your support', a: 'Amount', d: 'Date' };
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 240" role="img" aria-label="${esc(t.h)}"><rect width="480" height="240" fill="#fff" stroke="#000" stroke-width="3"/><text x="32" y="70" font-family="sans-serif" font-size="26" font-weight="700" fill="#000">${esc(t.h)}</text>${showAmount ? `<text x="32" y="130" font-family="sans-serif" font-size="40" fill="#000">${esc(t.a)} ${esc(Number(amount).toLocaleString('en-US'))} THB</text>` : ''}${showDate ? `<text x="32" y="175" font-family="sans-serif" font-size="18" fill="#333">${esc(t.d)} ${esc(date)}</text>` : ''}<text x="32" y="215" font-family="monospace" font-size="14" fill="#555">#${esc(ref)}</text></svg>`;
}
function saveSlip({ db, S, dataDir, key, userId, amount, method, methodId = null, donorName = null, filename, buf, idemKey }) {
  amount = Math.round(Number(amount));
  if (!(amount >= S.get('donate.min_amount') && amount <= S.get('donate.max_amount'))) throw Object.assign(new Error('amount out of range'), { status: 400 });
  if (idemKey) { const ex = db.prepare('SELECT id,status FROM donations WHERE idem_key=? AND user_id=?').get(idemKey, userId); if (ex) return { ...ex, replay: true }; }
  if (buf.length > S.get('slip.max_bytes')) throw Object.assign(new Error('slip too large'), { status: 413 });
  const ext = path.extname(filename).slice(1).toLowerCase();
  if (!S.get('slip.allowed_ext').includes(ext)) throw Object.assign(new Error('slip must be an image'), { status: 415 });
  const m = verifyMagic(filename, buf.subarray(0, 4096)); if (!m.ok || !['png', 'jpg', 'webp'].includes(m.kind)) throw Object.assign(new Error('file content is not a valid image'), { status: 415 });
  const hash = sha256(buf);
  if (S.get('slip.dedupe_sha256') && db.prepare('SELECT 1 FROM donations WHERE slip_sha256=?').get(hash)) throw Object.assign(new Error('this slip was already submitted'), { status: 409 });
  const dir = path.join(dataDir, S.get('slip.dir')); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${hash}.enc`);
  fs.writeFileSync(file, S.get('slip.encrypt') ? encrypt(buf, key, hash) : buf, { mode: 0o600 });
  const now = Math.floor(Date.now() / 1000), exp = now + S.get('slip.retention_days') * 86400;
  const r = db.prepare('INSERT INTO donations(user_id,amount_thb,method,method_id,donor_name,slip_path,slip_sha256,idem_key,expires_at) VALUES(?,?,?,?,?,?,?,?,?)').run(userId, amount, method, methodId, donorName ? String(donorName).slice(0, 60) : null, file, hash, idemKey || null, exp);
  const id = Number(r.lastInsertRowid), card = renderCard({ amount, date: new Date().toISOString().slice(0, 10), ref: String(id).padStart(6, '0'), showAmount: S.get('slip.card_show_amount'), showDate: S.get('slip.card_show_date') });
  db.prepare('UPDATE donations SET public_card=? WHERE id=?').run(card, id);
  return { id, status: 'pending' };
}
function review(db, ids, adminId, approve, note = null) { // idempotent: only pending rows change
  const st = approve ? 'approved' : 'rejected', u = db.prepare("UPDATE donations SET status=?, reviewed_by=?, reviewed_at=unixepoch(), note=COALESCE(?,note) WHERE id=? AND status='pending'"), n = note ? String(note).slice(0, 300) : null;
  let changed = 0; db.exec('BEGIN'); try { for (const id of ids) changed += Number(u.run(st, adminId, n, id).changes); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } return { changed, skipped: ids.length - changed };
}
// Cash / offline / other-channel gifts the admin wants counted: no slip, approved immediately.
function addManual({ db, S, adminId, amount, method = 'custom', methodId = null, donorName = null, note = null, date = null }) {
  amount = Math.round(Number(amount)); if (!(amount >= 1 && amount <= S.get('donate.max_amount'))) throw Object.assign(new Error('amount out of range'), { status: 400 });
  const ts = date && Number.isFinite(Date.parse(date)) ? Math.floor(Date.parse(date) / 1000) : Math.floor(Date.now() / 1000);
  const r = db.prepare("INSERT INTO donations(user_id,amount_thb,method,method_id,donor_name,note,source,status,reviewed_by,reviewed_at,created_at) VALUES(NULL,?,?,?,?,?,'manual','approved',?,unixepoch(),?)").run(amount, String(method).slice(0, 20), methodId, donorName ? String(donorName).slice(0, 60) : null, note ? String(note).slice(0, 300) : null, adminId, ts);
  const id = Number(r.lastInsertRowid); db.prepare('UPDATE donations SET public_card=? WHERE id=?').run(renderCard({ amount, date: new Date(ts * 1000).toISOString().slice(0, 10), ref: String(id).padStart(6, '0'), showAmount: S.get('slip.card_show_amount'), showDate: S.get('slip.card_show_date') }), id); return { id };
}
function readSlip(row, key, S) { const b = fs.readFileSync(row.slip_path); return S.get('slip.encrypt') ? decrypt(b, key, row.slip_sha256) : b; }
function purgeExpired(db) { // auto-delete slips after N days; keep the row and the redacted card
  const rows = db.prepare('SELECT id,slip_path FROM donations WHERE slip_path IS NOT NULL AND expires_at<unixepoch()').all();
  for (const r of rows) { fs.rmSync(r.slip_path, { force: true }); db.prepare('UPDATE donations SET slip_path=NULL WHERE id=?').run(r.id); } return rows.length;
}
module.exports = { renderCard, saveSlip, review, addManual, readSlip, purgeExpired };
