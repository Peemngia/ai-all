// PromptPay (Thai QR Payment) EMVCo payload, generated fully offline.
function crc16(str) { // CRC-16/CCITT-FALSE: poly 0x1021, init 0xFFFF
  let crc = 0xFFFF;
  for (const b of Buffer.from(str, 'ascii')) { crc ^= b << 8; for (let i = 0; i < 8; i++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF; }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}
const tlv = (id, v) => id + String(v.length).padStart(2, '0') + v;
function target(id) {
  const d = String(id).replace(/[\s-]/g, '');
  if (/^0\d{9}$/.test(d)) return { tag: '01', val: '0066' + d.slice(1) };      // mobile
  if (/^\d{13}$/.test(d)) return { tag: '02', val: d };                         // national ID / tax ID
  if (/^\d{15}$/.test(d)) return { tag: '03', val: d };                         // e-wallet
  throw new Error('invalid PromptPay id');
}
function payload(id, amount) {
  const t = target(id);
  const hasAmt = amount != null && Number(amount) > 0;
  if (hasAmt && !(Number(amount) < 1e9)) throw new Error('invalid amount');
  const body = tlv('00', '01') + tlv('01', hasAmt ? '12' : '11') +
    tlv('29', tlv('00', 'A000000677010111') + tlv(t.tag, t.val)) +
    tlv('53', '764') + (hasAmt ? tlv('54', Number(amount).toFixed(2)) : '') + tlv('58', 'TH') + '6304';
  return body + crc16(body);
}
function verify(p) { return p.length > 8 && crc16(p.slice(0, -4)) === p.slice(-4); }
module.exports = { crc16, payload, verify };
