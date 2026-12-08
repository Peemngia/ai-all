// Turns ANY uploaded file into something a language model can use: text (documents, spreadsheets, slides, archives, code, logs, binaries' strings),
// images (native or converted, plus frames of videos) and metadata. Pure Node, no native dependencies; FFmpeg/ffprobe are used only if installed.
const fs = require('fs'), path = require('path'), zlib = require('zlib'), cp = require('child_process'), crypto = require('crypto');
const Z = require('./zip'), { htmlToText } = require('./tools');

const IMG_NATIVE = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const IMG_CONVERT = new Set(['bmp', 'tif', 'tiff', 'heic', 'heif', 'avif', 'ico', 'jfif']);
const VIDEO = new Set(['mp4', 'mkv', 'mov', 'avi', 'webm', 'm4v', 'flv', 'wmv', 'mpg', 'mpeg', '3gp', 'ts']);
const AUDIO = new Set(['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'opus', 'wma', 'aiff']);
const OFFICE_XML = new Set(['docx', 'docm', 'dotx', 'xlsx', 'xlsm', 'pptx', 'pptm']), ODF = new Set(['odt', 'ods', 'odp']);
const ext = n => path.extname(String(n)).slice(1).toLowerCase();
const xmlDecode = s => s.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (m, e) => { const l = e.toLowerCase(); if (l === 'amp') return '&'; if (l === 'lt') return '<'; if (l === 'gt') return '>'; if (l === 'quot') return '"'; if (l === 'apos') return "'"; const n = l[1] === 'x' ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10); try { return String.fromCodePoint(n); } catch { return ''; } });
const tidy = s => s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

// ---------- text sniffing: is this buffer text, and in which encoding? (Thai legacy files are often windows-874) ----------
function decodeText(buf) {
  if (!buf.length) return '';
  if (buf[0] === 0xFF && buf[1] === 0xFE) return buf.subarray(2).toString('utf16le');
  if (buf[0] === 0xFE && buf[1] === 0xFF) { const sw = Buffer.from(buf.subarray(2)); sw.swap16(); return sw.toString('utf16le'); }
  if (buf.includes(0)) return null;
  let s; try { s = new TextDecoder('utf-8', { fatal: true }).decode(buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF ? buf.subarray(3) : buf); } catch { try { s = new TextDecoder('windows-874').decode(buf); } catch { s = buf.toString('latin1'); } }
  let ctrl = 0; for (let i = 0; i < Math.min(s.length, 8000); i++) { const c = s.charCodeAt(i); if (c < 9 || (c > 13 && c < 32) || c === 0xFFFD) ctrl++; } return ctrl / Math.min(s.length, 8000) < 0.02 ? s : null;
}
const stringsOf = (buf, n = 60) => { const out = [], re = /[\x20-\x7e]{6,}/g, s = buf.toString('latin1'); let m; while ((m = re.exec(s)) && out.length < n) out.push(m[0].slice(0, 120)); return out; };
const magicOf = b => b.length < 4 ? 'empty or tiny' : b.subarray(0, 4).equals(Buffer.from('%PDF')) ? 'PDF' : b[0] === 0x50 && b[1] === 0x4b ? 'ZIP container' : b[0] === 0x7f && b.toString('latin1', 1, 4) === 'ELF' ? 'ELF executable' : b[0] === 0x4d && b[1] === 0x5a ? 'Windows executable (MZ)' : b.toString('latin1', 0, 15) === 'SQLite format 3' ? 'SQLite database' : b[0] === 0x1f && b[1] === 0x8b ? 'gzip' : b.toString('latin1', 0, 6) === '7z\xbc\xaf\x27\x1c' ? '7-Zip archive' : b.toString('latin1', 0, 4) === 'Rar!' ? 'RAR archive' : b.toString('latin1', 0, 4) === 'OggS' ? 'Ogg media' : b.toString('latin1', 0, 4) === 'RIFF' ? 'RIFF media' : 'unknown binary';

// ---------- Office / OpenDocument / EPUB (zip + XML) ----------
const members = (file, test) => Z.readEntries(file, { maxEntries: 20000 }).filter(e => !e.isDir && test(e.name));
const read = (file, e) => Z.readMember(file, e, { maxBytes: 40 * 1024 ** 2 }).toString('utf8');
function docxText(file) {
  const e = members(file, n => n === 'word/document.xml')[0]; if (!e) throw new Error('no word/document.xml'); const xml = read(file, e).replace(/<\/w:p><\/w:tc>(?!\s*<\/w:tr>)/g, '\u0001</w:p></w:tc>'); // a cell that is not the last in its row gets a separator
  const out = []; for (const p of xml.match(/<w:p[ >][\s\S]*?<\/w:p>/g) || []) {
    const h = /<w:pStyle w:val="(?:Heading|heading|Title)(\d?)"/.exec(p); let t = '';
    for (const m of p.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:br\/>|\u0001|\u0002/g)) t += m[1] !== undefined ? m[1] : m[0] === '<w:tab/>' ? '\t' : m[0] === '<w:br/>' ? '\n' : m[0] === '\u0001' ? ' | ' : '\n';
    t = xmlDecode(t); if (!t.trim()) { out.push(''); continue; } out.push((h ? '#'.repeat(Math.min(6, (+h[1] || 1))) + ' ' : (/<w:numPr>/.test(p) || /<w:pStyle w:val="List/.test(p)) ? '- ' : '') + t);
  } return tidy(out.join('\n').replace(/ \| \n/g, ' | ')); // cells of one row were separate paragraphs: glue them back together
}
function pptxText(file) {
  const num = n => +(/(\d+)\.xml$/.exec(n) || [0, 0])[1], sl = members(file, n => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => num(a.name) - num(b.name)), notes = Object.fromEntries(members(file, n => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(n)).map(e => [num(e.name), e]));
  const tx = xml => xmlDecode((xml.match(/<a:p[ >][\s\S]*?<\/a:p>/g) || []).map(p => [...p.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map(m => m[1]).join('')).filter(Boolean).join('\n'));
  return tidy(sl.map((e, i) => { const n = num(e.name); let t = `--- Slide ${i + 1} ---\n${tx(read(file, e))}`; if (notes[n]) { const nt = tx(read(file, notes[n])).replace(/^\d+\s*$/gm, '').trim(); if (nt) t += `\nNotes: ${nt}`; } return t; }).join('\n\n'));
}
function xlsxText(file, maxChars) {
  const ss = []; const sse = members(file, n => n === 'xl/sharedStrings.xml')[0]; if (sse) for (const si of read(file, sse).match(/<si>[\s\S]*?<\/si>/g) || []) ss.push(xmlDecode([...si.matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map(m => m[1]).join('')));
  const wb = members(file, n => n === 'xl/workbook.xml')[0], names = wb ? [...read(file, wb).matchAll(/<sheet [^>]*name="([^"]*)"/g)].map(m => xmlDecode(m[1])) : [];
  const num = n => +(/(\d+)\.xml$/.exec(n) || [0, 0])[1], sheets = members(file, n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort((a, b) => num(a.name) - num(b.name)), col = ref => { let n = 0; for (const ch of /^[A-Z]+/.exec(ref)[0]) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
  let out = ''; for (const [i, e] of sheets.entries()) { out += `--- Sheet: ${names[i] || 'Sheet' + (i + 1)} ---\n`; let rows = 0;
    for (const r of read(file, e).match(/<row[ >][\s\S]*?<\/row>/g) || []) { const cells = []; for (const c of r.match(/<c [^>]*?(?:\/>|>[\s\S]*?<\/c>)/g) || []) { const ref = /r="([A-Z]+\d+)"/.exec(c), ty = /t="(\w+)"/.exec(c), v = /<v>([^<]*)<\/v>/.exec(c), is = /<is>[\s\S]*?<\/is>/.exec(c); if (!ref) continue;
        let val = is ? xmlDecode([...is[0].matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map(m => m[1]).join('')) : v ? (ty && ty[1] === 's' ? ss[+v[1]] ?? '' : ty && ty[1] === 'b' ? (v[1] === '1' ? 'TRUE' : 'FALSE') : xmlDecode(v[1])) : ''; const f = /<f[^>]*>([^<]*)<\/f>/.exec(c); if (f && val === '') val = '=' + xmlDecode(f[1]); cells[col(ref[1])] = String(val).replace(/[\t\r\n]+/g, ' '); }
      if (cells.some(x => x)) { out += Array.from(cells, x => x ?? '').join('\t') + '\n'; if (++rows >= 20000 || out.length > maxChars * 2) { out += '...[more rows omitted]\n'; break; } } } out += '\n'; if (out.length > maxChars * 2) break; }
  return tidy(out);
}
function odfText(file) { const e = members(file, n => n === 'content.xml')[0]; if (!e) throw new Error('no content.xml'); return tidy(xmlDecode(read(file, e).replace(/<text:tab\/>/g, '\t').replace(/<text:line-break\/>/g, '\n').replace(/<\/text:(p|h)>/g, '\n').replace(/<\/table:table-cell>/g, '\t').replace(/<\/table:table-row>/g, '\n').replace(/<[^>]+>/g, ''))); }
function epubText(file) { return tidy(members(file, n => /\.(x?html?)$/i.test(n)).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 400).map(e => htmlToText(read(file, e)).text).filter(Boolean).join('\n\n')); }
function rtfText(s) { return tidy(s.replace(/\{\\\*[^{}]*\}/g, '').replace(/\\'([0-9a-f]{2})/gi, (m, h) => { try { return new TextDecoder('windows-874').decode(Buffer.from(h, 'hex')); } catch { return ''; } }).replace(/\\par[d]?/g, '\n').replace(/\\tab/g, '\t').replace(/\\u(-?\d+)\??/g, (m, n) => String.fromCharCode(n < 0 ? +n + 65536 : +n)).replace(/\\[a-z]+-?\d* ?/gi, '').replace(/[{}]/g, '')); }

// ---------- PDF: best-effort text (the model normally receives the PDF natively; this serves read_file and oversized PDFs) ----------
function a85(str) { const s = str.replace(/^\s*<~/, '').replace(/~>\s*$/, '').replace(/\s+/g, ''), out = []; let grp = [], n = 0;
  for (const ch of s) { if (ch === 'z' && !grp.length) { out.push(0, 0, 0, 0); continue; } grp.push(ch.charCodeAt(0) - 33); if (grp.length === 5) { let v = 0; for (const g of grp) v = v * 85 + g; out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); grp = []; } n++; }
  if (grp.length > 1) { const k = grp.length; while (grp.length < 5) grp.push(84); let v = 0; for (const g of grp) v = v * 85 + g; const b = [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]; out.push(...b.slice(0, k - 1)); } return Buffer.from(out); }
function pdfText(buf) {
  const s = buf.toString('latin1'), out = []; let m; const re = /stream\r?\n([\s\S]*?)\r?\n?endstream/g;
  const unesc = t => t.replace(/\\([nrtbf()\\]|\d{1,3})/g, (x, c) => ({ n: '\n', r: '', t: '\t', b: '', f: '' }[c] ?? (/\d/.test(c) ? String.fromCharCode(parseInt(c, 8)) : c)));
  while ((m = re.exec(s)) && out.length < 4000) { let data = Buffer.from(m[1], 'latin1'); if (/~>\s*$/.test(m[1])) { try { data = a85(m[1]); } catch { /* keep raw */ } } try { data = zlib.inflateSync(data, { maxOutputLength: 20 * 1024 ** 2 }); } catch { /* not flate */ } const t = data.toString('latin1'); if (!/\bT[jJ]\b/.test(t)) continue;
    for (const b of t.match(/\[(?:[^\]\\]|\\.)*\]\s*TJ|\((?:[^()\\]|\\.)*\)\s*Tj|\bT\*|\bET\b/g) || []) { if (b === 'ET' || b === 'T*') out.push('\n'); else out.push((b.match(/\((?:[^()\\]|\\.)*\)/g) || []).map(x => unesc(x.slice(1, -1))).join('')); } }
  return tidy(out.join('').replace(/[^\x09\x0a\x20-\x7e\xa0-\xff]/g, ''));
}

// ---------- archives ----------
function tarEntries(buf) { const out = []; for (let o = 0; o + 512 <= buf.length && out.length < 5000;) { const name = buf.toString('utf8', o, o + 100).replace(/\0.*$/, ''); if (!name) break; const size = parseInt(buf.toString('latin1', o + 124, o + 136).replace(/\0.*$/, '').trim() || '0', 8) || 0, type = String.fromCharCode(buf[o + 156] || 48); out.push({ name, size, dir: type === '5', data: type === '0' || type === '\0' ? buf.subarray(o + 512, o + 512 + size) : null }); o += 512 + Math.ceil(size / 512) * 512; } return out; }

// ---------- video / audio via ffprobe + ffmpeg ----------
const run = (bin, args, { timeout = 20000, maxBuffer = 12 * 1024 ** 2, enc = 'buffer' } = {}) => new Promise(res => cp.execFile(bin, args, { timeout, maxBuffer, encoding: enc }, (e, out) => res(e ? null : out)));
async function mediaInfo(file) { const o = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { timeout: 15000, enc: 'utf8' }); if (!o) return null; try { return JSON.parse(o); } catch { return null; } }
const describeMedia = (j, name) => { const f = j.format || {}, v = (j.streams || []).find(s => s.codec_type === 'video'), a = (j.streams || []).find(s => s.codec_type === 'audio'), tags = f.tags || {};
  return [`Media file: ${name}`, f.duration ? `Duration: ${Math.round(f.duration)} s (${Math.floor(f.duration / 60)}m ${Math.round(f.duration % 60)}s)` : '', f.size ? `Size: ${f.size} bytes` : '', f.bit_rate ? `Bitrate: ${Math.round(f.bit_rate / 1000)} kbps` : '', v ? `Video: ${v.codec_name} ${v.width}x${v.height} ${v.avg_frame_rate && v.avg_frame_rate !== '0/0' ? v.avg_frame_rate + ' fps' : ''}` : '', a ? `Audio: ${a.codec_name} ${a.sample_rate || ''} Hz ${a.channels || ''} ch` : (v ? 'Audio: none' : ''), ...Object.entries(tags).slice(0, 12).map(([k, x]) => `Tag ${k}: ${String(x).slice(0, 120)}`)].filter(Boolean).join('\n'); };
async function videoFrames(file, dur, n) { const out = []; for (let i = 0; i < n; i++) { const t = dur ? ((i + 0.5) / n) * dur : i; const b = await run('ffmpeg', ['-v', 'error', '-ss', t.toFixed(2), '-i', file, '-frames:v', '1', '-vf', 'scale=768:-2', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '5', '-'], { timeout: 20000, maxBuffer: 6 * 1024 ** 2 }); if (b && b.length > 200) out.push({ mime: 'image/jpeg', data: b.toString('base64'), label: `t=${t.toFixed(1)}s` }); } return out; }

// ---------- main entry ----------
// Returns { kind, text, imgs:[{mime,data,label}], native: 'image'|'pdf'|null, notes:[] }. `native` means the file itself should be sent as an image/PDF part.
async function extract(file, name, { maxChars = 700000, frames = 6, wantFrames = true } = {}) {
  const e = ext(name), st = fs.statSync(file), res = { kind: 'binary', text: '', imgs: [], native: null, notes: [], size: st.size };
  const head = Buffer.alloc(Math.min(st.size, 65536)); { const fd = fs.openSync(file, 'r'); try { fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); } }
  const cap = t => { if (t.length > maxChars) { res.total = t.length; res.truncated = true; return t.slice(0, maxChars); } res.total = t.length; return t; };
  try {
    if (IMG_NATIVE[e]) { res.kind = 'image'; res.native = 'image'; return res; }
    if (e === 'pdf' || head.toString('latin1', 0, 5) === '%PDF-') { res.kind = 'pdf'; res.native = 'pdf'; if (st.size <= 60 * 1024 ** 2) res.text = cap(pdfText(fs.readFileSync(file))); return res; }
    if (IMG_CONVERT.has(e)) { res.kind = 'image'; const b = await run('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-vf', 'scale=\'min(1600,iw)\':-2', '-f', 'image2pipe', '-vcodec', 'png', '-'], { maxBuffer: 20 * 1024 ** 2 }); if (b) res.imgs.push({ mime: 'image/png', data: b.toString('base64'), label: name }); else res.notes.push('image format needs FFmpeg on the server to be converted'); return res; }
    if (VIDEO.has(e) || AUDIO.has(e)) { const j = await mediaInfo(file); res.kind = VIDEO.has(e) ? 'video' : 'audio';
      if (!j) { res.text = `Media file ${name} (${st.size} bytes). FFmpeg/ffprobe is not installed on the server, so its content cannot be inspected.`; return res; }
      res.text = describeMedia(j, name); const dur = +(j.format || {}).duration || 0;
      if (res.kind === 'video' && wantFrames && frames > 0) { res.imgs = await videoFrames(file, dur, frames); res.notes.push(res.imgs.length ? `${res.imgs.length} frames sampled across the video are attached as images (${res.imgs.map(i => i.label).join(', ')})` : 'could not extract video frames'); }
      res.notes.push('speech/audio is not transcribed: only metadata' + (res.kind === 'video' ? ' and sampled frames' : '') + ' are available'); return res; }
    if (OFFICE_XML.has(e) || ODF.has(e) || e === 'epub') { res.kind = 'document'; const x = e[0] === 'd' ? docxText(file) : e[0] === 'x' ? xlsxText(file, maxChars) : e[0] === 'p' ? pptxText(file) : e === 'epub' ? epubText(file) : odfText(file); res.text = cap(x || ''); if (!x) res.notes.push('no text found in the document'); return res; }
    if (head[0] === 0x50 && head[1] === 0x4b && (head[2] === 3 || head[2] === 5)) { // any zip-like container: zip, jar, apk, whl, unknown extensions ...
      res.kind = 'archive'; const list = Z.readEntries(file, { maxEntries: 20000 }), files = list.filter(x => !x.isDir); let out = `Archive ${name}: ${files.length} files, ${list.length - files.length} folders\n`; out += files.slice(0, 400).map(x => `  ${x.name}  (${x.size} bytes${x.flags & 1 ? ', encrypted' : ''})`).join('\n') + (files.length > 400 ? `\n  ... ${files.length - 400} more` : '') + '\n';
      let budget = maxChars - out.length, shown = 0; const order = files.filter(x => !(x.flags & 1) && x.size > 0 && x.size <= 2 * 1024 ** 2 && !/\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf|mp[34]|zip|jar|class|exe|dll|so|bin)$/i.test(x.name)).sort((a, b) => (/readme|package\.json|manifest|pom\.xml|requirements|config|\.md$|\.txt$/i.test(b.name) ? 1 : 0) - (/readme|package\.json|manifest|pom\.xml|requirements|config|\.md$|\.txt$/i.test(a.name) ? 1 : 0) || a.name.localeCompare(b.name));
      for (const x of order) { if (budget < 400 || shown >= 40) break; let t; try { const buf = Z.readMember(file, x, { maxBytes: 2 * 1024 ** 2 }); t = decodeText(buf); } catch { continue; } if (t == null) continue; const piece = t.slice(0, Math.min(budget - 100, 12000)); out += `\n=== ${x.name} ===\n${piece}${piece.length < t.length ? '\n...[file cut]' : ''}\n`; budget -= piece.length + x.name.length + 12; shown++; }
      if (files.length > shown) res.notes.push(`showing ${shown} readable text files out of ${files.length}; the rest were skipped (binary, too large or over the size budget)`); res.text = cap(out); return res; }
    if (head[0] === 0x1f && head[1] === 0x8b) { res.kind = 'archive'; const raw = zlib.gunzipSync(fs.readFileSync(file), { maxOutputLength: 200 * 1024 ** 2 }); const t = /\.(tar\.gz|tgz)$/i.test(name) || raw.toString('latin1', 257, 262) === 'ustar' ? (() => { const es = tarEntries(raw); let o = `Tar archive ${name}: ${es.filter(x => !x.dir).length} files\n` + es.slice(0, 400).map(x => `  ${x.name} (${x.size} bytes)`).join('\n') + '\n'; for (const x of es.filter(x => x.data && x.size > 0 && x.size < 2 * 1024 ** 2).slice(0, 40)) { const d = decodeText(x.data); if (d != null && o.length < maxChars) o += `\n=== ${x.name} ===\n${d.slice(0, 12000)}\n`; } return o; })() : decodeText(raw); if (t == null) { res.text = `Compressed binary ${name}: ${magicOf(raw)}`; return res; } res.text = cap(t); return res; }
    if (e === 'tar') { res.kind = 'archive'; const es = tarEntries(fs.readFileSync(file)); let o = `Tar archive ${name}: ${es.filter(x => !x.dir).length} files\n` + es.slice(0, 400).map(x => `  ${x.name} (${x.size} bytes)`).join('\n') + '\n'; for (const x of es.filter(x => x.data && x.size > 0 && x.size < 2 * 1024 ** 2).slice(0, 40)) { const d = decodeText(x.data); if (d != null && o.length < maxChars) o += `\n=== ${x.name} ===\n${d.slice(0, 12000)}\n`; } res.text = cap(o); return res; }
    if (e === 'rtf' || head.toString('latin1', 0, 5) === '{\\rtf') { res.kind = 'document'; res.text = cap(rtfText(fs.readFileSync(file, 'latin1'))); return res; }
    // plain text of any extension (code, logs, csv, json, env, srt ...): read as much as the cap needs
    const sniff = decodeText(head);
    if (sniff != null) { res.kind = 'text'; const buf = Buffer.alloc(Math.min(st.size, maxChars * 4 + 8)); const fd = fs.openSync(file, 'r'); try { fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); } let t = decodeText(buf) ?? sniff; res.text = cap(t); if (buf.length < st.size) { res.truncated = true; res.total = st.size; res.byteBased = true; } return res; }
    // unknown binary: identify it and show printable strings (useful for executables, firmware, databases ...)
    res.kind = 'binary'; res.text = `Binary file ${name}: ${st.size} bytes, looks like: ${magicOf(head)}.\nPrintable strings found near the start:\n${stringsOf(head).join('\n')}`; res.notes.push('this is a binary format that cannot be read as text'); return res;
  } catch (err) { res.notes.push('could not read this file: ' + String(err.message || err).slice(0, 160)); if (!res.text) res.text = `File ${name} (${st.size} bytes) could not be read: ${String(err.message || err).slice(0, 160)}`; return res; }
}

// Cached extraction of the full text so read_file can page through big documents without re-parsing.
async function cachedText(app, row, { maxChars = 4 * 1024 ** 2 } = {}) {
  const dir = path.join(app.dataDir, 'cache', 'extract'), st = fs.statSync(row.path), key = crypto.createHash('sha1').update(`${row.id}:${st.size}:${st.mtimeMs}`).digest('hex'), f = path.join(dir, key + '.json');
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { /* miss */ }
  const x = await extract(row.path, row.filename, { maxChars, frames: 0, wantFrames: false }), out = { kind: x.kind, text: x.text, notes: x.notes, total: x.total || x.text.length };
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.writeFileSync(f, JSON.stringify(out)); const all = fs.readdirSync(dir).map(n => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs })).sort((a, b) => b.t - a.t); for (const o of all.slice(300)) fs.rmSync(path.join(dir, o.n), { force: true }); } catch { /* cache is optional */ }
  return out;
}
module.exports = { extract, cachedText, decodeText, pdfText, docxText, xlsxText, pptxText, odfText, tarEntries, ext, IMG_NATIVE };
