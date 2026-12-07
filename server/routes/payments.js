// Donations + payment destinations. Public: where to pay and the donor wall. Admin: destinations CRUD, review queue, manual entries, stats, CSV.
// Changing WHERE money goes needs super_admin (and is written to the activity log with the account masked); reviewing slips needs editor.
const PP = require('../lib/promptpay'), D = require('../lib/donate'), M = require('../lib/payments');
const like = s => '%' + String(s).replace(/[\\%_]/g, m => '\\' + m) + '%';

module.exports = app => {
  const { db, S, route, log, key } = app, guard = fn => async c => { try { return await fn(c); } catch (e) { if (e.status) return c.fail(e.status, e.message); throw e; } };
  const on = c => S.get('flag.donate') && S.get('donate.enabled') ? true : (c.fail(403, 'disabled'), false);

  // ---- public ----
  route('GET', '/api/donate/info', { auth: false }, async c => {
    if (!on(c)) return; const amt = Math.round(Number(c.query.amount)) || null, dyn = S.get('donate.dynamic_qr_amount');
    const st = S.get('donate.show_goal') && S.get('donate.goal_thb') > 0 ? M.stats(db, S).goal : null;
    c.send(200, { methods: M.rows(db, true).map(m => M.publicView(m, { amount: amt, dynamic: dyn })), quick: S.get('donate.quick_amounts'), goal: st, currency: S.get('donate.currency') });
  });
  // Raw image body; metadata in query. Idempotency via X-Idempotency-Key.
  route('POST', '/api/donations/slip', { auth: 'user', rate: 'slip_per_hour' }, async c => {
    if (!on(c)) return; const buf = await c.raw(S.get('slip.max_bytes') + 1), mid = Math.trunc(+c.query.method_id) || null, m = mid ? db.prepare('SELECT id,kind FROM payment_methods WHERE id=? AND enabled=1').get(mid) : null;
    if (mid && !m) return c.fail(400, 'unknown payment method');
    try { c.send(201, D.saveSlip({ db, S, dataDir: app.dataDir, key, userId: c.user.id, amount: c.query.amount, method: m ? m.kind : (c.query.method === 'bank' ? 'bank' : 'promptpay'), methodId: m ? m.id : null, donorName: c.query.name, filename: String(c.query.filename || 'slip.png'), buf, idemKey: c.req.headers['x-idempotency-key'] })); log(c.user, 'slip_submit', c.query.amount, c.ip); }
    catch (e) { c.fail(e.status || 400, e.message); }
  });
  route('GET', '/api/donations/mine', { auth: 'user' }, async c => c.send(200, db.prepare('SELECT id,amount_thb,method,status,public_card,created_at FROM donations WHERE user_id=? ORDER BY id DESC').all(c.user.id)));
  route('GET', '/api/donations/wall', { auth: false }, async c => c.send(200, S.get('donate.public_donor_wall') ? db.prepare("SELECT id,public_card FROM donations WHERE status='approved' ORDER BY id DESC LIMIT 30").all() : []));

  // ---- admin: destinations ----
  route('GET', '/api/admin/payment-methods', { auth: 'viewer' }, async c => c.send(200, M.rows(db, false).map(m => ({ ...m, payload: m.kind === 'promptpay' ? M.publicView(m).payload : undefined }))));
  const detail = m => `#${m.id} ${m.kind} ${m.label}${m.account_id ? ' ' + M.mask(m.account_id) : ''}`;
  route('POST', '/api/admin/payment-methods', { auth: 'super_admin', rate: 'admin_per_min' }, guard(async c => { const m = M.create(db, await c.json()); log(c.user, 'payment_create', detail(m), c.ip); c.send(201, m); }));
  route('PATCH', '/api/admin/payment-methods/:id', { auth: 'super_admin', rate: 'admin_per_min' }, guard(async c => {
    const b = await c.json(), { before, after } = M.update(db, +c.params.id, b), ch = ['label', 'account_id', 'account_name', 'bank_name', 'network', 'url', 'note', 'enabled', 'sort'].filter(k => String(before[k]) !== String(after[k]));
    log(c.user, 'payment_update', `${detail(after)} changed: ${ch.map(k => k === 'account_id' ? `account_id ${M.mask(before[k])}→${M.mask(after[k])}` : k).join(', ') || 'nothing'}`, c.ip); c.send(200, after);
  }));
  route('DELETE', '/api/admin/payment-methods/:id', { auth: 'super_admin', rate: 'admin_per_min' }, async c => {
    const m = db.prepare('SELECT * FROM payment_methods WHERE id=?').get(+c.params.id); if (!m) return c.fail(404, 'no such payment method');
    db.prepare('DELETE FROM payment_methods WHERE id=?').run(m.id); log(c.user, 'payment_delete', detail(m), c.ip); c.send(200, { ok: true });
  });
  route('GET', '/api/admin/payment-methods/:id/qr', { auth: 'viewer' }, async c => { // preview payload exactly as donors will get it
    const m = db.prepare("SELECT * FROM payment_methods WHERE id=? AND kind='promptpay'").get(+c.params.id); if (!m) return c.fail(404, 'not a PromptPay destination');
    const p = M.publicView(m, { amount: Number(c.query.amount) || null, dynamic: true }).payload; c.send(200, { payload: p, valid: !!p && PP.verify(p) });
  });

  // ---- admin: donations ----
  const sel = "SELECT d.id,d.amount_thb,d.method,d.method_id,d.status,d.source,d.donor_name,d.note,d.slip_sha256,d.created_at,d.expires_at,d.slip_path IS NOT NULL has_slip,u.email,u.name user_name,pm.label method_label FROM donations d LEFT JOIN users u ON u.id=d.user_id LEFT JOIN payment_methods pm ON pm.id=d.method_id";
  const filter = q => { const cond = ['1=1'], args = []; if (q.status && q.status !== 'all') { cond.push('d.status=?'); args.push(String(q.status)); } if (q.q) { cond.push("(u.email LIKE ? ESCAPE '\\' OR d.donor_name LIKE ? ESCAPE '\\' OR d.note LIKE ? ESCAPE '\\')"); args.push(like(q.q), like(q.q), like(q.q)); }
    const t = v => { const n = Date.parse(v); return Number.isFinite(n) ? Math.floor(n / 1000) : null; }, f = q.from && t(q.from), to = q.to && t(q.to); if (f) { cond.push('d.created_at>=?'); args.push(f); } if (to) { cond.push('d.created_at<?'); args.push(to + 86400); } return { sql: cond.join(' AND '), args }; };
  route('GET', '/api/admin/donations', { auth: 'editor' }, async c => { const w = filter({ status: 'pending', ...c.query }); c.send(200, db.prepare(`${sel} WHERE ${w.sql} ORDER BY d.id DESC LIMIT 300`).all(...w.args).map(r => ({ ...r, has_slip: !!r.has_slip }))); });
  route('GET', '/api/admin/donations/stats', { auth: 'viewer' }, async c => c.send(200, M.stats(db, S)));
  route('GET', '/api/admin/donations/export', { auth: 'admin', rate: 'admin_per_min' }, async c => {
    const w = filter({ status: 'all', ...c.query }), rs = db.prepare(`${sel} WHERE ${w.sql} ORDER BY d.id DESC LIMIT ?`).all(...w.args, S.get('admin.export_max_rows'));
    log(c.user, 'donations_export', `${rs.length} rows`, c.ip); c.res.setHeader('Content-Disposition', 'attachment; filename="donations.csv"'); c.send(200, M.toCsv(rs), 'text/csv');
  });
  route('GET', '/api/admin/donations/:id/slip', { auth: 'admin' }, async c => {
    if (!S.get('slip.admin_view_original')) return c.fail(403, 'disabled'); const r = db.prepare('SELECT * FROM donations WHERE id=?').get(+c.params.id); if (!r || !r.slip_path) return c.fail(404, 'slip not available');
    const buf = D.readSlip(r, key, S); log(c.user, 'slip_view', r.id, c.ip); c.res.setHeader('Cache-Control', 'no-store'); c.send(200, buf, 'application/octet-stream');
  });
  route('POST', '/api/admin/donations/review', { auth: 'editor', rate: 'admin_per_min' }, async c => {
    const b = await c.json(); if (!Array.isArray(b.ids) || !b.ids.length || b.ids.length > 200 || !b.ids.every(Number.isInteger)) return c.fail(400, 'ids[] required');
    const r = D.review(db, b.ids, c.user.id, b.action === 'approve', b.note); log(c.user, 'donation_' + (b.action === 'approve' ? 'approve' : 'reject'), b.ids.join(','), c.ip); c.send(200, r);
  });
  route('POST', '/api/admin/donations/manual', { auth: 'admin', rate: 'admin_per_min' }, guard(async c => {
    const b = await c.json(), m = b.method_id ? db.prepare('SELECT id,kind FROM payment_methods WHERE id=?').get(+b.method_id) : null;
    const r = D.addManual({ db, S, adminId: c.user.id, amount: b.amount, method: m ? m.kind : String(b.method || 'custom'), methodId: m ? m.id : null, donorName: b.donor_name, note: b.note, date: b.date }); log(c.user, 'donation_manual', `#${r.id} ${b.amount}`, c.ip); c.send(201, r);
  }));
  route('PATCH', '/api/admin/donations/:id', { auth: 'editor', rate: 'admin_per_min' }, async c => { // admin note only
    const b = await c.json(), r = db.prepare('UPDATE donations SET note=? WHERE id=?').run(String(b.note ?? '').slice(0, 300) || null, +c.params.id); if (!r.changes) return c.fail(404, 'not found'); c.send(200, { ok: true });
  });
};
