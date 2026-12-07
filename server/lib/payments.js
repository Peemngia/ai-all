// Payment / donation destinations managed from Admin -> Payments. Replaces the five flat donate.* settings
// (promptpay_id, promptpay_name, bank_*), which could hold only one PromptPay and one bank account.
const PP = require('./promptpay');
const KINDS = ['promptpay', 'bank', 'truemoney', 'paypal', 'crypto', 'link', 'custom'];
const E = (message, status = 400) => Object.assign(new Error(message), { status });
const str = (v, max) => String(v ?? '').trim().slice(0, max);
const digits = v => String(v ?? '').replace(/[\s-]/g, '');

function httpsUrl(v, field = 'url') {
  let u; try { u = new URL(String(v || '').trim()); } catch { throw E(`${field} must be a full https:// link`); }
  if (u.protocol !== 'https:' || u.username || u.password) throw E(`${field} must be a plain https:// link`);
  return u.toString().slice(0, 300);
}
const mask = v => { const s = String(v || ''); return s.length > 4 ? '…' + s.slice(-4) : s ? '…' : ''; };

// Validates one destination and returns the normalised columns. Throws {status:400} with a readable reason.
function clean(d, ex = null) {
  const kind = d.kind ?? ex?.kind; if (!KINDS.includes(kind)) throw E('kind must be one of: ' + KINDS.join(', '));
  const pick = k => d[k] !== undefined ? d[k] : (ex ? ex[k] : '');
  const o = { kind, label: str(pick('label'), 60), account_id: str(pick('account_id'), 130), account_name: str(pick('account_name'), 80), bank_name: str(pick('bank_name'), 60), network: str(pick('network'), 24), url: '', note: str(pick('note'), 500) };
  if (kind === 'promptpay') { o.account_id = digits(o.account_id); try { PP.payload(o.account_id, null); } catch { throw E('invalid PromptPay id (use a 10-digit mobile number, 13-digit national/tax ID or 15-digit e-wallet ID)'); } o.bank_name = o.network = ''; }
  else if (kind === 'bank') { o.account_id = o.account_id.replace(/\s+/g, ''); if (!o.bank_name) throw E('bank_name required'); if (!/^\d[\d-]{5,24}$/.test(o.account_id)) throw E('account number must be 6-25 digits (dashes allowed)'); if (!o.account_name) throw E('account_name required'); o.network = ''; }
  else if (kind === 'truemoney') { o.account_id = digits(o.account_id); if (!/^0\d{9}$/.test(o.account_id)) throw E('TrueMoney wallet = 10-digit mobile number starting with 0'); o.bank_name = o.network = ''; }
  else if (kind === 'paypal') { o.url = httpsUrl(pick('url')); const h = new URL(o.url).hostname.toLowerCase(); if (!(h === 'paypal.me' || h === 'www.paypal.me' || h === 'paypal.com' || h.endsWith('.paypal.com'))) throw E('PayPal link must be on paypal.me or paypal.com'); o.account_id = o.bank_name = o.network = ''; }
  else if (kind === 'crypto') { if (!o.network) throw E('network required (e.g. BTC, ETH, USDT-TRC20)'); if (!/^[A-Za-z0-9:_.\-]{16,120}$/.test(o.account_id)) throw E('wallet address looks invalid'); o.bank_name = ''; }
  else if (kind === 'link') { o.url = httpsUrl(pick('url')); o.account_id = o.bank_name = o.network = ''; }
  else { if (!o.note) throw E('note required (what should donors do?)'); o.account_id = o.bank_name = o.network = ''; }
  if (!o.label) o.label = { promptpay: 'PromptPay', bank: o.bank_name || 'Bank transfer', truemoney: 'TrueMoney Wallet', paypal: 'PayPal', crypto: o.network || 'Crypto', link: 'Donate link', custom: 'Other' }[kind];
  return o;
}

const rows = (db, enabledOnly) => db.prepare(`SELECT * FROM payment_methods ${enabledOnly ? 'WHERE enabled=1' : ''} ORDER BY sort,id`).all();
function create(db, d) {
  const o = clean(d), sort = Number.isFinite(+d.sort) && d.sort !== undefined && d.sort !== '' ? Math.trunc(+d.sort) : (db.prepare('SELECT COALESCE(MAX(sort),0)+10 s FROM payment_methods').get().s);
  const r = db.prepare('INSERT INTO payment_methods(kind,label,account_id,account_name,bank_name,network,url,note,enabled,sort) VALUES(?,?,?,?,?,?,?,?,?,?)').run(o.kind, o.label, o.account_id, o.account_name, o.bank_name, o.network, o.url, o.note, d.enabled === false ? 0 : 1, sort);
  return db.prepare('SELECT * FROM payment_methods WHERE id=?').get(Number(r.lastInsertRowid));
}
function update(db, id, d) {
  const ex = db.prepare('SELECT * FROM payment_methods WHERE id=?').get(id); if (!ex) throw E('no such payment method', 404);
  const o = clean({ ...d, kind: ex.kind }, ex), en = d.enabled !== undefined ? (d.enabled ? 1 : 0) : ex.enabled, sort = d.sort !== undefined && Number.isFinite(+d.sort) ? Math.trunc(+d.sort) : ex.sort;
  db.prepare('UPDATE payment_methods SET label=?,account_id=?,account_name=?,bank_name=?,network=?,url=?,note=?,enabled=?,sort=?,updated_at=unixepoch() WHERE id=?').run(o.label, o.account_id, o.account_name, o.bank_name, o.network, o.url, o.note, en, sort, id);
  return { before: ex, after: db.prepare('SELECT * FROM payment_methods WHERE id=?').get(id) };
}

// What donors see. PromptPay gets an offline EMVCo payload, with the amount baked in when dynamic QR is on.
function publicView(m, { amount = null, dynamic = true } = {}) {
  const v = { id: m.id, kind: m.kind, label: m.label, account_id: m.account_id, account_name: m.account_name, bank_name: m.bank_name, network: m.network, url: m.url, note: m.note };
  if (m.kind === 'promptpay') { try { v.payload = PP.payload(m.account_id, dynamic ? amount : null); } catch { v.payload = null; } }
  return v;
}

// One-time upgrade: copy the old flat settings into payment_methods, then delete those settings rows.
function importLegacy(db, retired) {
  const get = k => { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); try { return r ? String(JSON.parse(r.value) || '').trim() : ''; } catch { return ''; } };
  const had = retired.filter(k => db.prepare('SELECT 1 FROM settings WHERE key=?').get(k));
  if (!had.length) return 0; let n = 0;
  if (!db.prepare('SELECT 1 FROM payment_methods LIMIT 1').get()) {
    const ppId = get('donate.promptpay_id'), ppName = get('donate.promptpay_name'), bankNo = get('donate.bank_account_no');
    if (ppId) try { create(db, { kind: 'promptpay', label: 'PromptPay', account_id: ppId, account_name: ppName, sort: 10 }); n++; } catch { /* invalid old value: skip, admin can re-enter */ }
    if (bankNo) try { create(db, { kind: 'bank', label: get('donate.bank_name') || 'Bank transfer', bank_name: get('donate.bank_name') || 'Bank', account_id: bankNo, account_name: get('donate.bank_account_name') || '-', sort: 20 }); n++; } catch { /* skip */ }
  }
  const del = db.prepare('DELETE FROM settings WHERE key=?'); for (const k of had) del.run(k);
  return n;
}

function stats(db, S) {
  const one = (sql, ...a) => db.prepare(sql).get(...a), all = (sql, ...a) => db.prepare(sql).all(...a), monthStart = Math.floor(new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime() / 1000);
  const ap = one("SELECT COUNT(*) n, COALESCE(SUM(amount_thb),0) s FROM donations WHERE status='approved'"), goal = S.get('donate.goal_thb') || 0, period = S.get('donate.goal_period');
  const raised = period === 'month' ? one("SELECT COALESCE(SUM(amount_thb),0) s FROM donations WHERE status='approved' AND created_at>=?", monthStart).s : ap.s;
  return { approved: ap, by_status: Object.fromEntries(all('SELECT status,COUNT(*) n FROM donations GROUP BY status').map(r => [r.status, r.n])),
    by_month: all("SELECT strftime('%Y-%m',created_at,'unixepoch') m, COUNT(*) n, SUM(amount_thb) s FROM donations WHERE status='approved' GROUP BY m ORDER BY m DESC LIMIT 12").reverse(),
    by_method: all("SELECT method k, COUNT(*) n, SUM(amount_thb) s FROM donations WHERE status='approved' GROUP BY method ORDER BY s DESC"),
    top: all("SELECT COALESCE(u.name,d.donor_name,'-') n, SUM(d.amount_thb) s FROM donations d LEFT JOIN users u ON u.id=d.user_id WHERE d.status='approved' GROUP BY COALESCE(d.user_id,d.donor_name) ORDER BY s DESC LIMIT 5"),
    goal: { amount: goal, raised, period, percent: goal > 0 ? Math.min(100, Math.round(raised / goal * 100)) : null }, pending: one("SELECT COUNT(*) n FROM donations WHERE status='pending'").n };
}

const q = v => '"' + String(v ?? '').replace(/"/g, '""').replace(/^([=+\-@])/, "'$1") + '"'; // quote + neutralise spreadsheet formulas
function toCsv(rs) {
  return '\ufeff' + ['id,date,status,source,method,amount_thb,donor,user_email,note', ...rs.map(r => [r.id, new Date(r.created_at * 1000).toISOString(), r.status, r.source, r.method, r.amount_thb, r.donor_name, r.email, r.note].map(q).join(','))].join('\r\n');
}
module.exports = { KINDS, clean, rows, create, update, publicView, importLegacy, stats, toCsv, mask, E };
