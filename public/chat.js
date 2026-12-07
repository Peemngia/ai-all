// Chat UI (ported from AI Hub, rewritten for the strict CSP: no inline handlers, event delegation everywhere).
const CH = { providers: [], sel: new Set(), conv: null, msgs: [], busy: 0, atts: [], editing: -1, models: {}, modelList: {}, quota: null, act: null };
const LS = { get: (k, d) => { try { const v = localStorage.getItem('chat.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } }, set: (k, v) => localStorage.setItem('chat.' + k, JSON.stringify(v)) };
const lc = o => (LANG === 'th' ? o.th ?? o.name_th : o.en ?? o.name_en) || o.th || o.en || o.name_th || o.name_en || '';
const colorOf = s => `color-mix(in srgb,var(--text) ${60 + [...String(s)].reduce((a, c) => a * 31 + c.charCodeAt(0), 7) % 5 * 8}%,var(--bg))`;
const flagOn = k => CFG['flag.' + k] !== false;

// ---------- rendering ----------
// ---------- files the AI gives you: a fenced block named file:<name> becomes a download card ----------
const MIME = { md: 'text/markdown', txt: 'text/plain', csv: 'text/csv', json: 'application/json', html: 'text/html', htm: 'text/html', xml: 'application/xml', yaml: 'text/yaml', yml: 'text/yaml', py: 'text/x-python', js: 'text/javascript', ts: 'text/plain', css: 'text/css', sql: 'application/sql', svg: 'image/svg+xml', srt: 'text/plain', vtt: 'text/vtt', ini: 'text/plain', toml: 'text/plain', sh: 'text/x-shellscript', bat: 'text/plain', log: 'text/plain' };
const safeName = n => String(n || 'file.txt').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '').slice(0, 100) || 'file.txt';
const fileBlob = (name, text) => { const ext = (name.split('.').pop() || '').toLowerCase(); if (ext === 'docx') return makeDocx(text); if (ext === 'xlsx') return makeXlsx(text); return new Blob([ext === 'csv' ? '\ufeff' + text : text], { type: (MIME[ext] || 'text/plain') + ';charset=utf-8' }); };
const saveBlob = (name, blob) => { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); };
// files found in one message: [{name, text}] (complete blocks only)
function aiFiles(content) { const out = [], parts = String(content || '').split('```'); for (let i = 1; i < parts.length; i += 2) { if (i === parts.length - 1 && parts.length % 2 === 0) break; const nl = parts[i].indexOf('\n'), head = (nl < 0 ? parts[i] : parts[i].slice(0, nl)).trim(); const m = /^file:\s*(.+)$/i.exec(head); if (m) out.push({ name: safeName(m[1]), text: nl < 0 ? '' : parts[i].slice(nl + 1).replace(/\n$/, '') }); } return out; }
// minimal ZIP writer ("store", no compression): enough to hand several files over at once
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return b => { let c = ~0; for (let i = 0; i < b.length; i++) c = t[(c ^ b[i]) & 255] ^ (c >>> 8); return ~c >>> 0; }; })();
function makeZip(files) {
  const enc = new TextEncoder(), parts = [], cd = []; let off = 0; const seen = new Set();
  for (const f of files) { let nm = f.name, n = 1; while (seen.has(nm)) nm = f.name.replace(/(\.[^.]*)?$/, `-${++n}$1`); seen.add(nm);
    const name = enc.encode(nm), data = enc.encode(f.text), crc = CRC(data), h = new DataView(new ArrayBuffer(30)); h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint32(14, crc, true); h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, name.length, true);
    parts.push(h.buffer, name, data); const c = new DataView(new ArrayBuffer(46)); c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint32(16, crc, true); c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, name.length, true); c.setUint32(42, off, true); cd.push(c.buffer, name); off += 30 + name.length + data.length; }
  const cdSize = cd.reduce((a, b) => a + b.byteLength, 0), e = new DataView(new ArrayBuffer(22)); e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, cdSize, true); e.setUint32(16, off, true);
  return new Blob([...parts, ...cd, e.buffer], { type: 'application/zip' });
}
// ---------- real Word / Excel / PDF files built in the browser (no server, no libraries) ----------
const xe = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
function zipBlob(files, type) { const b = makeZip(files); return new Blob([b], { type }); }
function runsXml(t, base = '') { // **bold**, *italic*, `code` inside one line -> w:r runs
  let out = ''; for (const part of String(t).split(/(\*\*[^*]+\*\*|`[^`]+`|\*[^*\s][^*]*\*)/)) { if (!part) continue; let rp = base, txt = part;
    if (/^\*\*[^*]+\*\*$/.test(part)) { rp += '<w:b/>'; txt = part.slice(2, -2); } else if (/^`[^`]+`$/.test(part)) { rp += '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>'; txt = part.slice(1, -1); } else if (/^\*[^*\s][^*]*\*$/.test(part)) { rp += '<w:i/>'; txt = part.slice(1, -1); }
    out += `<w:r>${rp ? `<w:rPr>${rp}</w:rPr>` : ''}<w:t xml:space="preserve">${xe(txt)}</w:t></w:r>`; } return out; }
function makeDocx(md) {
  const L = String(md).replace(/\r/g, '').split('\n'), body = []; let i = 0; const para = (inner, ppr = '') => `<w:p>${ppr ? `<w:pPr>${ppr}</w:pPr>` : ''}${inner}</w:p>`;
  const cells = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim()), isSep = l => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l || '');
  while (i < L.length) { const l = L[i]; let m;
    if (!l.trim()) { i++; continue; }
    if ((m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(l))) { const n = Math.min(m[1].length, 3); body.push(para(runsXml(m[2]), `<w:pStyle w:val="Heading${n}"/>`)); i++; continue; }
    if (/\|/.test(l) && isSep(L[i + 1])) { const head = cells(l); i += 2; const rows = [head]; while (i < L.length && /\|/.test(L[i]) && L[i].trim()) rows.push(cells(L[i++]));
      body.push(`<w:tbl><w:tblPr><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(s => `<w:${s} w:val="single" w:sz="4" w:space="0" w:color="999999"/>`).join('')}</w:tblBorders></w:tblPr>${rows.map((r, ri) => `<w:tr>${head.map((_, k) => `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/></w:tcPr>${para(runsXml(r[k] || '', ri === 0 ? '<w:b/>' : ''))}</w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`, para('')); continue; }
    if ((m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(l))) { const lvl = Math.min(3, Math.floor(m[1].length / 2)), num = /\d/.test(m[2]); body.push(para(runsXml((num ? m[2] + ' ' : '• ') + m[3]), `<w:ind w:left="${360 + lvl * 360}" w:hanging="260"/>`)); i++; continue; }
    if (/^\s*>/.test(l)) { body.push(para(runsXml(l.replace(/^\s*>\s?/, ''), '<w:i/><w:color w:val="555555"/>'), '<w:ind w:left="480"/>')); i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { body.push(para('', '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="999999"/></w:pBdr>')); i++; continue; }
    if (/^```/.test(l)) { const code = []; i++; while (i < L.length && !/^```/.test(L[i])) code.push(L[i++]); i++; for (const c of code) body.push(para(`<w:r><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:sz w:val="19"/></w:rPr><w:t xml:space="preserve">${xe(c)}</w:t></w:r>`, '<w:shd w:val="clear" w:fill="F2F2F2"/>')); continue; }
    const p = []; while (i < L.length && L[i].trim() && !/^(#{1,6}\s|\s*>|\s*([-*+]|\d+[.)])\s|```)/.test(L[i]) && !(/\|/.test(L[i]) && isSep(L[i + 1]))) p.push(L[i++]); body.push(para(p.map((x, k) => (k ? '<w:r><w:br/></w:r>' : '') + runsXml(x)).join('')));
  }
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"', hs = n => `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="${360 - n * 60}" w:after="120"/></w:pPr><w:rPr><w:b/><w:sz w:val="${40 - n * 6}"/></w:rPr></w:style>`;
  return zipBlob([
    { name: '[Content_Types].xml', text: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>' },
    { name: '_rels/.rels', text: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>' },
    { name: 'word/_rels/document.xml.rels', text: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>' },
    { name: 'word/styles.xml', text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Cordia New" w:eastAsia="Calibri"/><w:sz w:val="22"/><w:szCs w:val="28"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${hs(1)}${hs(2)}${hs(3)}</w:styles>` },
    { name: 'word/document.xml', text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body>${body.join('')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>` },
  ], 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
}
function parseDelim(text) { // CSV / TSV with quotes -> rows
  const t = String(text).replace(/^\ufeff/, ''), first = t.split('\n').find(l => l.trim()) || '', d = first.split('\t').length > first.split(',').length ? '\t' : first.split(';').length > first.split(',').length ? ';' : ','; const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < t.length; i++) { const ch = t[i]; if (q) { if (ch === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; } else if (ch === '"') q = true; else if (ch === d) { row.push(cur); cur = ''; } else if (ch === '\n') { row.push(cur.replace(/\r$/, '')); rows.push(row); row = []; cur = ''; } else cur += ch; }
  if (cur || row.length) { row.push(cur.replace(/\r$/, '')); rows.push(row); } return rows.filter(r => r.some(c => c !== ''));
}
function makeXlsx(text) {
  const sheets = []; const parts = String(text).split(/^--- Sheet: (.+?) ---\s*$/m); if (parts.length === 1) sheets.push({ name: 'Sheet1', rows: parseDelim(text) }); else for (let i = 1; i < parts.length; i += 2) sheets.push({ name: parts[i].replace(/[\\/?*\[\]:]/g, ' ').slice(0, 31) || 'Sheet' + (i + 1) / 2, rows: parseDelim(parts[i + 1]) });
  const col = n => { let s = ''; for (n++; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s; return s; };
  const sheetXml = rows => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols><col min="1" max="${Math.max(1, ...rows.map(r => r.length))}" width="18" customWidth="1"/></cols><sheetData>${rows.map((r, ri) => `<row r="${ri + 1}">${r.map((c, ci) => { const ref = col(ci) + (ri + 1), v = String(c); if (/^=/.test(v) && v.length > 1) return `<c r="${ref}"><f>${xe(v.slice(1))}</f></c>`; if (v !== '' && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(v.trim()) && !/^0\d/.test(v.trim())) return `<c r="${ref}"><v>${v.trim()}</v></c>`; return `<c r="${ref}" t="inlineStr"${ri === 0 ? ' s="1"' : ''}><is><t xml:space="preserve">${xe(v)}</t></is></c>`; }).join('')}</row>`).join('')}</sheetData></worksheet>`;
  return zipBlob([
    { name: '[Content_Types].xml', text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>` },
    { name: '_rels/.rels', text: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
    { name: 'xl/workbook.xml', text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((s, i) => `<sheet name="${xe(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: 'xl/styles.xml', text: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>' },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, text: sheetXml(s.rows) })),
  ], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
}
// PDF: rendered with the browser's own engine (fonts, Thai, tables) through the print dialog -> "Save as PDF"
function printAsPdf(name, text) {
  const f = document.createElement('iframe'); f.style.cssText = 'position:fixed;left:-9999px;width:900px;height:1200px;border:0'; f.srcdoc = `<!doctype html><meta charset="utf-8"><title>${esc(name.replace(/\.pdf$/i, ''))}</title><style>body{font:14px/1.6 system-ui,'Noto Sans Thai',sans-serif;margin:24px;color:#111}table{border-collapse:collapse}th,td{border:1px solid #999;padding:4px 8px}pre{background:#f3f3f3;padding:8px;white-space:pre-wrap}blockquote{border-left:3px solid #bbb;margin-left:0;padding-left:12px;color:#555}</style><body>${/^\s*</.test(text) ? text.replace(/<script[\s\S]*?<\/script>/gi, '') : md(text)}`;
  f.onload = () => { try { f.contentWindow.focus(); f.contentWindow.print(); } catch { toast(t('chat.print_fail'), true); } setTimeout(() => f.remove(), 60000); }; document.body.appendChild(f);
}
function fileCard(name, code, partial) {
  const isPdf = /\.pdf$/i.test(name);
  const kb = new Blob([code]).size; return `<div class="cb filecard" data-fname="${esc(name)}"><div class="ch"><span>📄 <b>${esc(name)}</b> <small class="muted">${kb < 1024 ? kb + ' B' : (kb / 1024).toFixed(1) + ' KB'}</small></span><span class="row" style="gap:4px">${partial ? `<small class="muted">${t('chat.file_writing')}</small>` : `${/\.(html?|svg)$/i.test(name) ? `<button data-act="pvfile">▶ ${t('chat.file_run')}</button>` : ''}<button class="primary" data-act="${isPdf ? 'pdffile' : 'dlfile'}">${isPdf ? '🖨 ' + t('chat.file_pdf') : '⬇ ' + t('chat.file_download')}</button><button class="ghost" data-act="savefile">📁 ${t('chat.file_save')}</button>`}</span></div><details><summary class="muted">${t('chat.file_preview')}</summary><pre>${esc(code)}</pre></details></div>`;
}
function codeBlock(x, partial) { const i = x.indexOf('\n'), lang = i < 0 ? '' : x.slice(0, i).trim(), code = i < 0 ? x : x.slice(i + 1); const fm = /^file:\s*(.+)$/i.exec(lang); if (fm && i >= 0) return fileCard(safeName(fm[1]), code.replace(/\n$/, ''), partial); return `<div class="cb"><div class="ch"><span>${esc(lang || 'code')}</span><button class="ghost" data-act="copycode">${t('common.copy')}</button></div><pre>${esc(code)}</pre></div>`; }
// Markdown -> safe HTML. Everything is escaped first; only tags generated here are emitted.
function span(raw) {
  return String(raw).split('`').map((x, i) => {
    if (i % 2) return `<code>${esc(x)}</code>`; let t = esc(x);
    t = t.replace(/\*\*([^*\n]+?)\*\*/g, '<b>$1</b>').replace(/(^|[^*\w])\*([^*\s][^*\n]*?)\*(?![*\w])/g, '$1<i>$2</i>').replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
    t = t.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (m, a, u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${a}</a>`);
    return t.replace(/(^|[\s(>])(https?:\/\/[^\s<)"]+[^\s<)".,;:!?])/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
  }).join('');
}
function inline(s) {
  const L = String(s).replace(/\r/g, '').split('\n'); let h = '', i = 0; const isTbl = k => k + 1 < L.length && /\|/.test(L[k]) && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(L[k + 1]);
  const cells = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
  while (i < L.length) {
    const l = L[i]; let m;
    if (!l.trim()) { i++; continue; }
    if ((m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(l))) { const n = Math.min(m[1].length + 2, 6); h += `<h${n}>${span(m[2])}</h${n}>`; i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { h += '<hr>'; i++; continue; }
    if (isTbl(i)) { const head = cells(l); i += 2; const rows = []; while (i < L.length && /\|/.test(L[i]) && L[i].trim()) rows.push(cells(L[i++])); h += `<div class="tw"><table><thead><tr>${head.map(c => `<th>${span(c)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${head.map((_, k) => `<td>${span(r[k] || '')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`; continue; }
    if (/^\s*>/.test(l)) { const q = []; while (i < L.length && /^\s*>/.test(L[i])) q.push(L[i++].replace(/^\s*>\s?/, '')); h += `<blockquote>${inline(q.join('\n'))}</blockquote>`; continue; }
    if ((m = /^(\s*)([-*+]|\d+[.)])\s+/.exec(l))) { const ord = /\d/.test(m[2]), items = []; while (i < L.length && (m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(L[i]))) { items.push({ d: Math.min(3, Math.floor(m[1].length / 2)), t: m[3] }); i++; }
      h += (ord ? '<ol>' : '<ul>') + items.map(x => `<li style="margin-left:${x.d * 18}px">${span(x.t)}</li>`).join('') + (ord ? '</ol>' : '</ul>'); continue; }
    const p = []; while (i < L.length && L[i].trim() && !/^(#{1,6}\s|\s*>|\s*([-*+]|\d+[.)])\s)/.test(L[i]) && !isTbl(i) && !/^\s*([-*_])(\s*\1){2,}\s*$/.test(L[i])) p.push(L[i++]); h += `<p>${p.map(span).join('<br>')}</p>`;
  }
  return h;
}
function traceHtml(m) {
  const tr = Array.isArray(m.trace) ? m.trace : []; if (!tr.length) return '';
  const ic = { calculator: '🧮', datetime: '🕒', web_search: '🔎', fetch_url: '🌐', read_file: '📄', remember: '💾' };
  return `<div class="trace">${tr.map(x => x.type === 'thinking' ? `<details><summary>🧠 ${t('chat.thinking')}${x.live ? '…' : ''}</summary><pre>${esc(x.text || '')}</pre></details>` : `<details class="tc"><summary><span class="chip">${ic[x.name] || '🛠'} ${esc(x.name)}${x.args && Object.values(x.args)[0] ? ' · ' + esc(String(Object.values(x.args)[0]).slice(0, 60)) : ''} ${x.pending ? '⏳' : x.ok ? '✓' : '✗'}</span></summary>${x.result ? `<pre>${esc(x.result)}</pre>` : ''}</details>`).join('')}</div>`;
}
const md = s => { const p = String(s || '').split('```'); return p.map((x, i) => i % 2 ? codeBlock(x, i === p.length - 1) : inline(x)).join(''); };
const provName = id => (CH.providers.find(p => p.id === id) || {}).name || id || 'AI';
const modelOf = id => CH.models[id] || (CH.providers.find(p => p.id === id) || {}).model || '';
function msgHtml(m, i) {
  const user = m.role === 'user', name = user ? ME.name : provName(m.provider), av = user ? 'color-mix(in srgb,var(--text) 40%,var(--bg))' : colorOf(m.provider || 'x');
  const files = (m.att || []).map(a => /\.(png|jpe?g|gif|webp)$/i.test(a.name) ? `<img class="th" alt="${esc(a.name)}" src="/api/files/${esc(a.id)}/download">` : `<span class="chip">📎 ${esc(a.name)}</span>`).join('') + (m.docs || []).map(d => `<span class="chip">📄 ${esc(d.name)}</span>`).join('');
  const body = CH.editing === i ? `<textarea class="edit" rows="4">${esc(m.content)}</textarea><div class="row"><button class="primary" data-act="saveedit" data-i="${i}">${t('chat.resend')}</button><button data-act="canceledit">${t('common.cancel')}</button></div>`
    : (traceHtml(m) + (m.content ? md(m.content) : (m.err || (m.trace && m.trace.length) ? '' : '<span class="dots"><i></i><i></i><i></i></span>')));
  const errHtml = m.err ? `<div class="err">❌ ${esc(m.err)}${/context|too long|too large|token|413|maximum/i.test(m.err) ? `<br><small>💡 ${t('chat.ctx_hint')}</small>` : ''}</div>` : '';
  const a = (act, label) => `<button class="ghost" data-act="${act}" data-i="${i}">${label}</button>`, voice = flagOn('voice_output') && window.speechSynthesis;
  const acts = [m.content && a('copy', '📋 ' + t('common.copy')), user && !CH.busy && a('edit', '✏️ ' + t('chat.edit')), !user && m.content && voice && a('tts', '🔊 ' + t('chat.read')), !user && (m.ac ? a('stop', '⏹ ' + t('chat.stop')) : a('regen', '🔄 ' + t('chat.regen'))), !user && m.id && !m.ac && m.content && CFG['ai.answer_rating'] !== false && (a('rate_up', m.rating === 1 ? '👍✓' : '👍') + a('rate_down', m.rating === -1 ? '👎✓' : '👎')), !user && !m.ac && aiFiles(m.content).length > 1 && a('zipfiles', '🗜 ' + t('chat.file_zip', { n: aiFiles(m.content).length })), a('del', '🗑 ' + t('common.delete'))].filter(Boolean).join('');
  return `<div class="row-msg ${m.role}"><div class="av" style="background:${av}" aria-hidden="true">${esc([...name][0] || '?').toUpperCase()}</div><div class="m${m.err ? ' er' : ''}">${user ? '' : `<div class="tag">${esc(name)}${m.model ? ' · ' + esc(m.model) : ''}</div>`}${files}<div class="mb">${body}</div>${errHtml}<div class="act">${acts}</div></div></div>`;
}
function renderThread() {
  const th = $('#thread'); if (!th) return; const near = th.scrollHeight - th.scrollTop - th.clientHeight < 140; let h = '';
  if (!CH.msgs.length) h = `<div class="empty"><h1>${esc(LANG === 'th' ? CFG['app.tagline_th'] : CFG['app.tagline_en'])}</h1><p class="muted">${t(!CH.providers.length ? 'chat.no_providers' : CH.sel.size ? 'chat.hint' : 'chat.pick_first')}</p>${!CH.providers.length && ME && ['admin', 'super_admin'].includes(ME.role) ? `<a href="/admin">${t('nav.admin')}</a>` : ''}</div>`;
  for (let i = 0; i < CH.msgs.length; i++) {
    const m = CH.msgs[i]; if (m.role === 'assistant') { let j = i; while (j + 1 < CH.msgs.length && CH.msgs[j + 1].role === 'assistant' && CH.msgs[j + 1].grp === m.grp) j++; if (j > i) { h += '<div class="cmpgrid">'; for (let k = i; k <= j; k++) h += msgHtml(CH.msgs[k], k); h += '</div>'; i = j; continue; } }
    h += msgHtml(m, i);
  }
  th.innerHTML = h; if (near) th.scrollTop = 1e9; const sb = $('#send'); if (sb) sb.textContent = CH.busy ? '⏹ ' + t('chat.stop') : t('chat.send');
}
let raf = 0; const renderSoon = () => raf || (raf = requestAnimationFrame(() => { raf = 0; renderThread(); }));

// ---------- sidebar ----------
const CGROUPS = ['pinned', 'today', 'yesterday', 'week', 'month', 'older'];
function convGroup(c) {
  if (c.pinned) return 'pinned'; const n = new Date(), start = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime(), ts = (c.updated_at || c.created_at) * 1000;
  return ts >= start ? 'today' : ts >= start - 864e5 ? 'yesterday' : ts >= start - 7 * 864e5 ? 'week' : ts >= start - 30 * 864e5 ? 'month' : 'older';
}
async function loadMemory() {
  try { const r = await api('GET', '/api/me/memory'); $('#memwrap').hidden = !r.enabled; $('#memlist').innerHTML = r.items.map(m => `<div class="row"><span class="grow">${esc(m.fact)}</span><button class="ghost" data-md="${m.id}" aria-label="${t('common.delete')}">🗑</button></div>`).join('') || `<small class="muted">${t('chat.memory_none')}</small>`; } catch { /* not logged in */ }
}
async function loadConvs() {
  const q = ($('#convq') || {}).value || '', l = await api('GET', '/api/conversations?q=' + encodeURIComponent(q)), cur = CH.conv && CH.conv.id; CH.convList = l;
  const by = {}; for (const c of l) (by[convGroup(c)] = by[convGroup(c)] || []).push(c);
  $('#convs').innerHTML = CGROUPS.filter(g => by[g]).map(g => `<div class="ghd" role="presentation">${t('chat.g_' + g)}</div>` + by[g].map(c => `<div class="ci${c.id === cur ? ' on' : ''}" role="listitem"><a href="#/chat/${c.id}" title="${esc(c.title)}" data-rn="${c.id}">${esc(c.title === 'New chat' ? t('chat.untitled') : c.title)}</a><button class="ghost cim" data-cm="${c.id}" aria-haspopup="menu" aria-expanded="false" aria-label="${t('chat.options')}">⋯</button></div>`).join('')).join('') || `<p class="muted" style="padding:8px">${t(q ? 'common.none' : 'chat.no_history')}</p>`;
}
function closeCMenu() { const m = $('#cmenu'); if (!m) return; m.hidden = true; $$('.cim[aria-expanded=true]').forEach(b => b.setAttribute('aria-expanded', 'false')); }
function openCMenu(btn) {
  const id = +btn.dataset.cm, c = (CH.convList || []).find(x => x.id === id), m = $('#cmenu'); if (!c) return; const r = btn.getBoundingClientRect();
  m.innerHTML = `<button role="menuitem" data-ca="pin">${c.pinned ? '📌 ' + t('chat.unpin') : '📌 ' + t('chat.pin')}</button><button role="menuitem" data-ca="rename">✏️ ${t('chat.rename')}</button><button role="menuitem" data-ca="delete">🗑 ${t('common.delete')}</button>`; m.dataset.id = id; m.hidden = false;
  m.style.left = Math.min(r.right - 10, innerWidth - m.offsetWidth - 8) + 'px'; m.style.top = Math.min(r.bottom + 2, innerHeight - m.offsetHeight - 8) + 'px'; btn.setAttribute('aria-expanded', 'true'); m.querySelector('button').focus();
}
function showQuota() { const q = CH.quota, el = $('#quota'); if (!el) return; if (!ME) { el.innerHTML = ''; return; } el.innerHTML = `<div class="muted">${q && q.limit ? t('chat.quota', { used: q.used, limit: q.limit }) : t('chat.quota_unlimited')}</div>${q && q.limit ? `<div class="bar" style="width:100%"><i style="width:${Math.min(100, q.used / q.limit * 100)}%"></i></div>` : ''}`; }
async function refreshQuota() { try { CH.quota = (await api('GET', '/api/auth/me')).quota; showQuota(); } catch { /* ignore */ } }

// ---------- provider -> model picker ----------
// Step 1 choose the AI company (live status + free/paid), step 2 choose one of ITS models. Step 2 stays locked until step 1 is done.
const pvOf = id => CH.providers.find(p => p.id === id);
const pvState = p => (p && p.state) || 'unknown';
const freeOnly = () => LS.get('freeonly', false);
function renderChips() {
  const el = $('#chips2'); if (!el) return; const cmp = $('#cmp') && $('#cmp').checked; if (cmp === false && CH.sel.size > 1) CH.sel = new Set([[...CH.sel][0]]);
  if (CH.act && !CH.sel.has(CH.act)) CH.act = [...CH.sel][0] || null; const open = $('#pickpanel') && !$('#pickpanel').hidden, one = CH.sel.size === 1 ? pvOf([...CH.sel][0]) : null;
  const label = !CH.sel.size ? '① ' + t('chat.pick_provider') : one ? `<span class="muted">${esc(one.name)}</span> · <b>${esc(modelOf(one.id))}</b>` : t('chat.n_ai', { n: CH.sel.size });
  el.innerHTML = `<button id="aipick" data-pick="1" class="${CH.sel.size ? '' : 'primary'}" aria-haspopup="dialog" aria-expanded="${!!open}" style="min-width:230px;text-align:left">${label} ▾</button>` +
    (CH.sel.size > 1 ? [...CH.sel].map(id => { const p = pvOf(id); return p ? `<button class="chip pv on" data-pvopen="${esc(id)}"><i style="background:${colorOf(id)}"></i>${esc(p.name)} · ${esc(modelOf(id))}</button>` : ''; }).join('') : '');
}
async function refreshProviders() { try { const r = await api('GET', '/api/providers'); CH.providers = r.providers; for (const id of [...CH.sel]) if (!pvOf(id)) CH.sel.delete(id); if (CH.act && !pvOf(CH.act)) CH.act = null; } catch { /* keep the old list */ } }
function drawPicker() {
  const pn = $('#pickpanel'); if (!pn || pn.hidden) return; const fo = freeOnly(), list = CH.providers.filter(p => !fo || p.pricing !== 'paid');
  $('#freeonly').checked = fo;
  $('#pvlist').innerHTML = list.map(p => { const off = p.available === false;
    return `<button class="pvcard${CH.sel.has(p.id) ? ' on' : ''}${CH.act === p.id ? ' cur' : ''}" data-pv="${esc(p.id)}" aria-pressed="${CH.sel.has(p.id)}" ${off ? 'aria-disabled="true"' : ''}><span class="row" style="gap:6px"><b class="grow">${esc(p.name)}</b>${stBadge(pvState(p))}</span><span class="row" style="gap:6px">${priceBadge(p.pricing, p.free_note)}${p.ms ? `<small class="muted">${p.ms} ms</small>` : ''}</span>${p.note ? `<small class="muted">${esc(p.note)}</small>` : ''}</button>`; }).join('') || `<p class="muted">${t(fo ? 'chat.no_free' : 'chat.no_providers')}</p>`;
  const locked = !CH.act; $('#modelq').disabled = locked; $('#modelbox').classList.toggle('locked', locked);
  if (locked) $('#modellist').innerHTML = `<p class="muted" style="padding:8px">🔒 ${t('chat.model_locked')}</p>`; else drawModels();
}
async function loadModels(id) {
  if (!id) return; const c = CH.modelList[id]; if (c && c.live) return drawModels();
  $('#modellist').innerHTML = `<small class="muted">${t('chat.loading_models')}</small>`;
  try { CH.modelList[id] = await api('POST', '/api/models', { provider: id }); } catch (e) { CH.modelList[id] = { list: [], pricing: {}, note: e.message }; } if (CH.act === id) drawModels();
}
function drawModels() {
  if (!CH.act) return; const d = CH.modelList[CH.act] || { list: [], pricing: {} }, v = $('#modelq').value.trim(), q = v.toLowerCase(), cur = modelOf(CH.act), fo = freeOnly(), pr = d.pricing || {};
  const l = d.list.filter(x => x.toLowerCase().includes(q) && (!fo || pr[x] !== 'paid')).slice(0, 300), o = (m, label, badge = '') => `<button class="ghost ml" data-m="${esc(m)}">${label}${badge}</button>`;
  $('#modellist').innerHTML = `<small class="muted" style="display:block;padding:4px">${d.note ? '⚠ ' + esc(d.note) : '✅ ' + t('chat.live_models', { n: d.list.length })}</small>` + o('', '↺ ' + t('chat.default_model')) + (v && !d.list.includes(v) ? o(v, '➕ ' + t('chat.use_typed') + ': <b>' + esc(v) + '</b>') : '') + l.map(x => o(x, (x === cur ? '✓ ' : '') + esc(x), pr[x] ? ` <span class="badge pr ${esc(pr[x])}">${t('ai.mprice.' + pr[x])}</span>` : '')).join('');
}
async function togglePicker(force) {
  const pn = $('#pickpanel'); if (!pn) return; const show = force === undefined ? pn.hidden : force; if (!show) { pn.hidden = true; return renderChips(); }
  pn.hidden = false; renderChips(); drawPicker(); await refreshProviders(); renderChips(); drawPicker(); if (CH.act) { $('#modelq').value = ''; loadModels(CH.act); } const f = CH.act ? $('#modelq') : $('#pvlist button'); f && f.focus();
}
function togglePv(id) {
  const p = pvOf(id); if (!p) return; if (p.available === false) return toast(t('chat.provider_unavailable', { name: p.name }), true);
  const cmp = $('#cmp').checked; if (cmp) { CH.sel.has(id) && CH.sel.size > 1 ? CH.sel.delete(id) : CH.sel.add(id); if (CH.sel.size > (CFG['ai.compare_max'] || 4)) { CH.sel.delete(id); toast(t('chat.compare_max', { n: CFG['ai.compare_max'] || 4 }), true); } } else CH.sel = new Set([id]);
  CH.act = CH.sel.has(id) ? id : [...CH.sel][0]; LS.set('sel', [...CH.sel]); $('#modelq').value = ''; renderChips(); drawPicker(); loadModels(CH.act);
}
function pickModel(m) { if (!CH.act) return; if (m) CH.models[CH.act] = m; else delete CH.models[CH.act]; LS.set('models', CH.models); if (!$('#cmp').checked) $('#pickpanel').hidden = true; renderChips(); drawPicker(); }

// ---------- attachments ----------
const readAs = (f, how) => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r[how](f); });
function resizeImage(f) {
  return new Promise(res => { const url = URL.createObjectURL(f), im = new Image(); im.onload = () => { const mx = CFG['ai.image_max_px'] || 1568, k = Math.min(1, mx / Math.max(im.width, im.height)), cv = document.createElement('canvas'), cx = cv.getContext('2d'); cv.width = Math.max(1, im.width * k | 0); cv.height = Math.max(1, im.height * k | 0); cx.fillStyle = '#fff'; cx.fillRect(0, 0, cv.width, cv.height); cx.drawImage(im, 0, 0, cv.width, cv.height); cv.toBlob(b => { URL.revokeObjectURL(url); res(b ? new File([b], (f.name || 'image').replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' }) : null); }, 'image/jpeg', CFG['ai.image_quality'] || .85); }; im.onerror = () => res(null); im.src = url; });
}
function renderAtts() {
  const el = $('#attchips'); if (!el) return;
  el.innerHTML = CH.atts.map((a, i) => `<span class="chip">${a.thumb ? `<img src="${a.thumb}" alt="" style="height:26px;border-radius:5px">` : a.kind === 'doc' ? '📄' : '📎'} ${esc(a.name.slice(0, 28))}${a.size ? ` <small>${fmtBytes(a.size)}</small>` : ''}${a.pending ? ` <span class="bar"><i style="width:${Math.round((a.pct || 0) * 100)}%"></i></span>` : ''}<button class="ghost" data-rmatt="${i}" aria-label="${t('common.cancel')}">✕</button></span>`).join('');
}
async function addFile(f) {
  // ANY file type is accepted: it is uploaded in chunks and the server extracts what the model can read (Word, Excel, PowerPoint, PDF, zip, code, logs, video frames ...)
  const max = CFG['ai.max_attachments'] || 6; if (CFG['ai.allow_attachments'] === false) return toast(t('chat.att_disabled'), true);
  if (CH.atts.length >= max) return toast(t('chat.att_max', { n: max }), true);
  const isImg = /^image\/(png|jpe?g|gif|webp|bmp)/.test(f.type);
  if (isImg && CH.atts.filter(a => a.isImg).length >= (CFG['ai.max_images'] || 4)) return toast(t('chat.img_max', { n: CFG['ai.max_images'] || 4 }), true);
  try {
    const file = isImg ? (await resizeImage(f)) || f : f;
    const a = { kind: 'file', name: file.name, size: file.size, isImg, pending: true, pct: 0, ctl: new AbortController(), thumb: isImg ? URL.createObjectURL(file) : '' }; CH.atts.push(a); renderAtts();
    try { const r = await uploadFile(file, { signal: a.ctl.signal, onProgress: p => { a.pct = p; renderAtts(); } }); a.id = r.id; a.pending = false; } catch (e) { CH.atts = CH.atts.filter(x => x !== a); if (e.name !== 'AbortError') toast(e.message, true); } renderAtts();
  } catch { toast(t('chat.att_fail'), true); }
}
async function pickMyFile() {
  const rows = await api('GET', '/api/files?sort=new'), ok = rows, dlg = $('#filepick');
  $('#filepicklist').innerHTML = ok.map(r => `<button class="ghost ml" data-pf="${esc(r.id)}" data-n="${esc(r.filename)}" data-s="${r.size}">${esc(r.filename)} <small class="muted">${fmtBytes(r.size)}</small></button>`).join('') || `<p class="muted">${t('files.empty')}</p>`; dlg.showModal();
}

// ---------- sending ----------
async function ensureConv(title) { if (CH.conv) return CH.conv; const r = await api('POST', '/api/conversations', { title: 'New chat' }); CH.conv = { id: r.id, title: 'New chat' }; history.replaceState(null, '', '#/chat/' + r.id); return CH.conv; }
async function send() {
  if (CH.busy && !$('#msg').value.trim() && !CH.atts.length) { CH.msgs.forEach(m => m.ac && m.ac.abort()); return; }
  const text = $('#msg').value.trim(); if (!text && !CH.atts.length) return; if (!CH.sel.size) { toast(t('chat.pick_ai'), true); return togglePicker(true); } const bad = [...CH.sel].map(pvOf).find(p => p && p.available === false); if (bad) { toast(t('chat.provider_unavailable', { name: bad.name }), true); return togglePicker(true); } if (CH.atts.some(a => a.pending)) return toast(t('chat.wait_upload'), true);
  const atts = CH.atts; CH.atts = []; renderAtts(); $('#msg').value = ''; $('#msg').style.height = 'auto';
  try {
    const cv = await ensureConv(), r = await api('POST', `/api/conversations/${cv.id}/messages`, { content: text || t('chat.see_attached'), attachments: atts.filter(a => a.kind === 'file').map(a => a.id), docs: atts.filter(a => a.kind === 'doc').map(a => ({ name: a.name, text: a.text })) });
    CH.msgs.push({ id: r.id, role: 'user', content: text || t('chat.see_attached'), grp: r.grp, att: atts.filter(a => a.kind === 'file').map(a => ({ id: a.id, name: a.name })), docs: atts.filter(a => a.kind === 'doc').map(a => ({ name: a.name })) });
    if (cv.title === 'New chat') { cv.title = (text || atts[0].name).slice(0, 60); loadConvs(); } fan(r.grp);
  } catch (e) { toast(e.message, true); CH.atts = atts; renderAtts(); $('#msg').value = text; }
}
function fan(grp) { for (const pid of CH.sel) { const ph = { role: 'assistant', content: '', grp, provider: pid, model: modelOf(pid) }; CH.msgs.push(ph); run(ph); } renderThread(); }
async function run(ph) {
  const ac = new AbortController(); ph.ac = ac; ph.content = ''; ph.err = ''; CH.busy++; renderSoon(); const tp = LS.get('temp', '');
  try {
    const r = await fetch('/api/chat', { method: 'POST', signal: ac.signal, headers: { 'Content-Type': 'application/json', 'x-csrf-token': decodeURIComponent(cookie('csrf')) }, body: JSON.stringify({ conversation_id: CH.conv.id, ...(ph.id ? { replace: ph.id } : { regen: true }), group: ph.grp, provider: ph.provider, model: ph.model, system: $('#sys') ? $('#sys').value : '', temperature: tp === '' ? null : tp, stream: true, deep: !!($('#deep') && $('#deep').checked), tz: Intl.DateTimeFormat().resolvedOptions().timeZone, lang: LANG }) });
    if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(d.error || r.statusText); }
    if (!(r.headers.get('content-type') || '').includes('event-stream')) { const d = await r.json(); ph.id = d.message_id; ph.content = d.reply || ''; if (d.error) { ph.err = d.error; ph.content = ''; } }
    else {
      const rd = r.body.getReader(), dc = new TextDecoder(); let buf = '';
      for (;;) {
        const { done, value } = await rd.read(); if (done) break; buf += dc.decode(value, { stream: true }); let i;
        while ((i = buf.indexOf('\n\n')) >= 0) { const line = buf.slice(0, i).replace(/^data: /, ''); buf = buf.slice(i + 2); let e; try { e = JSON.parse(line); } catch { continue; } if (e.type === 'meta') ph.id = e.message_id; else if (e.type === 'delta') { ph.content += e.t; renderSoon(); } else if (e.type === 'thinking_start') { (ph.trace = ph.trace || []).push({ type: 'thinking', text: '', live: true }); renderSoon(); } else if (e.type === 'thinking') { const x = (ph.trace || []).findLast(z => z.type === 'thinking'); if (x) x.text += e.t; renderSoon(); } else if (e.type === 'tool') { (ph.trace = ph.trace || []).forEach(z => { z.live = false; }); ph.trace.push({ type: 'tool', name: e.name, args: e.args, pending: true }); renderSoon(); } else if (e.type === 'tool_result') { const x = (ph.trace || []).findLast(z => z.type === 'tool' && z.pending); if (x) { x.pending = false; x.ok = e.ok; x.result = e.result; } renderSoon(); } else if (e.type === 'error') ph.err = e.message; else if (e.type === 'done') CH.quota = { used: e.used, limit: e.limit }; }
      }
    }
  } catch (e) { if (e.name !== 'AbortError') ph.err = String(e.message || e); }
  ph.ac = null; CH.busy--; renderThread(); refreshQuota(); loadConvs(); if (!ph.err && CH.msgs.filter(x => x.role === 'assistant').length === 1) setTimeout(loadConvs, 3500); // AI-written title arrives a moment later
}
async function openConv(id) {
  CH.msgs = []; CH.conv = null; CH.editing = -1;
  if (id) { const c = await api('GET', '/api/conversations/' + id); CH.conv = { id: c.id, title: c.title }; CH.msgs = c.messages.map(m => ({ id: m.id, role: m.role, content: m.content, provider: m.provider, model: m.model, grp: m.grp, err: m.err, att: m.attachments ? JSON.parse(m.attachments) : [], docs: m.docs || [], rating: m.rating, trace: m.trace || null })); }
  renderThread(); loadConvs();
}

// ---------- per-message actions ----------
async function msgAction(act, i) {
  const m = CH.msgs[i]; if (!m && act !== 'canceledit') return;
  if (act === 'copy') { await navigator.clipboard.writeText(m.content); toast(t('common.copied')); }
  else if (act === 'stop') m.ac && m.ac.abort();
  else if (act === 'regen') run(m);
  else if (act === 'rate_up' || act === 'rate_down') { const r = act === 'rate_up' ? 1 : -1; try { if (m.rating === r) { await api('DELETE', `/api/messages/${m.id}/rating`); m.rating = null; } else { const comment = r === -1 ? (prompt(t('chat.rate_why')) || '') : ''; await api('POST', `/api/messages/${m.id}/rating`, { rating: r, comment }); m.rating = r; toast(t('chat.rate_thanks')); } renderThread(); } catch (e) { toast(e.message, true); } }
  else if (act === 'zipfiles') saveBlob('files.zip', makeZip(aiFiles(m.content)));
  else if (act === 'dlfile' || act === 'savefile') { /* handled from the card (needs the DOM node) */ }
  else if (act === 'edit') { CH.editing = i; renderThread(); }
  else if (act === 'canceledit') { CH.editing = -1; renderThread(); }
  else if (act === 'saveedit') { const txt = $('#thread textarea.edit').value.trim(); if (!txt) return; try { await api('POST', `/api/conversations/${CH.conv.id}/truncate`, { after: m.id, content: txt }); m.content = txt; CH.msgs.length = i + 1; CH.editing = -1; renderThread(); fan(m.grp); } catch (e) { toast(e.message, true); } }
  else if (act === 'del') { try { if (m.id) await api('DELETE', `/api/conversations/${CH.conv.id}/messages/${m.id}`); m.ac && m.ac.abort(); CH.msgs.splice(i, 1); renderThread(); } catch (e) { toast(e.message, true); } }
  else if (act === 'tts') { const s = speechSynthesis; if (s.speaking) { s.cancel(); return; } const u = new SpeechSynthesisUtterance(m.content.replace(/```[\s\S]*?```/g, ' code ')); u.lang = LANG === 'th' ? 'th-TH' : 'en-US'; s.speak(u); }
}
function voice() {
  const S = window.SpeechRecognition || window.webkitSpeechRecognition; if (!S) return toast(t('chat.no_voice'), true); const r = new S(), b = $('#mic'); r.lang = LANG === 'th' ? 'th-TH' : 'en-US';
  r.onresult = e => { $('#msg').value += e.results[0][0].transcript; }; r.onend = r.onerror = () => { b.textContent = '🎤'; }; b.textContent = '🔴'; r.start();
}
const download = (name, text, type = 'text/plain') => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); };
async function share() {
  if (!CH.conv || !CH.msgs.length) return toast(t('chat.empty'), true);
  try { const r = await api('POST', '/api/shares', { conversation_id: CH.conv.id }), url = location.origin + r.url; try { await navigator.clipboard.writeText(url); } catch { /* clipboard may be blocked */ } prompt(t('chat.share_note'), url); } catch (e) { toast(e.message, true); }
}

// ---------- the chat view ----------
async function vChat(id) {
  if (needLogin()) return;
  const loaded = await Promise.allSettled([api('GET', '/api/providers'), api('GET', '/api/auth/me')]); CH.providers = loaded[0].status === 'fulfilled' ? loaded[0].value.providers : []; if (loaded[1].status === 'fulfilled') CH.quota = loaded[1].value.quota;
  const def = loaded[0].status === 'fulfilled' ? loaded[0].value.default : '', saved = LS.get('sel', []).filter(x => CH.providers.some(p => p.id === x)); CH.models = LS.get('models', {}); CH.atts = [];
  const okAi = CH.providers.filter(p => p.available !== false), auto = CFG['ai.require_provider_choice'] === false || okAi.length === 1, firstId = (okAi.find(p => p.id === def) || okAi[0] || {}).id;
  CH.sel = new Set(saved.length ? saved.filter(x => (pvOf(x) || {}).available !== false) : auto && firstId ? [firstId] : []); CH.act = [...CH.sel][0] || null;
  const personas = CFG['ai.personas'] || [], quick = CFG['ai.quick_commands'] || [], cmpOn = flagOn('compare'), voiceIn = flagOn('voice_input') && (window.SpeechRecognition || window.webkitSpeechRecognition);
  view().innerHTML = `${CFG['app.notice'] ? `<div class="notice" role="note">📢 ${esc(CFG['app.notice'])}</div>` : ''}<div id="chatbox" class="wrap wide-chat"><div class="row" id="chips2" role="group" aria-label="AI"></div>
  <div style="position:relative;height:0"><div id="pickpanel" class="pop pick" role="dialog" aria-label="${t('chat.pick_provider')}" hidden><div class="row"><b class="grow">${t('chat.pick_title')}</b><label class="chip" style="margin:0"><input type="checkbox" id="freeonly"> ${t('chat.free_only')}</label><button class="ghost" data-pickclose="1" aria-label="${t('common.close')}">✕</button></div>
    <div class="pickgrid"><section aria-labelledby="pk1"><h3 id="pk1">① ${t('chat.step_provider')}</h3><div id="pvlist" class="stack"></div><a href="#/status" class="muted">${t('chat.see_status')}</a></section>
    <section id="modelbox" aria-labelledby="pk2"><h3 id="pk2">② ${t('chat.step_model')}</h3><input id="modelq" type="search" placeholder="${t('chat.model_search')}" style="width:100%" disabled><div id="modellist" style="max-height:300px;overflow:auto;margin-top:6px"></div></section></div></div></div>
  <div class="row"><select id="persona" aria-label="${t('chat.persona')}"><option value="">🎭 ${t('chat.persona')}</option>${personas.map((p, i) => `<option value="${i}">${esc(lc(p))}</option>`).join('')}</select><input id="sys" class="grow" placeholder="${t('chat.system')}" value="${esc(LS.get('sys', ''))}" ${CFG['ai.allow_user_system_prompt'] === false ? 'hidden' : ''}>
  ${cmpOn ? `<label class="chip" title="${t('chat.compare_tip')}"><input type="checkbox" id="cmp" ${LS.get('cmp', false) ? 'checked' : ''}> ⚖ ${t('chat.compare')}</label>` : '<input type="checkbox" id="cmp" hidden>'}
  ${CFG['ai.deep_enabled'] === false ? '' : `<label class="chip" title="${t('chat.deep_tip')}"><input type="checkbox" id="deep" ${LS.get('deep', false) ? 'checked' : ''}> 🧠 ${t('chat.deep')}</label>`}
  ${flagOn('share_chat') ? `<button class="ghost" id="share" title="${t('chat.share')}">🔗</button>` : ''}<button class="ghost" id="exportmd" title="${t('chat.export_md')}">⬇</button><button class="ghost" id="clearchat" title="${t('chat.clear')}">🗑</button></div>
  <div id="thread" aria-live="polite"></div>
  <div class="composer"><div id="attchips"></div><textarea id="msg" rows="2" placeholder="${t('chat.placeholder')}"></textarea><div class="row"><button class="ghost" id="attach" aria-label="${t('chat.attach')}">📎 ${t('chat.attach')}</button><button class="ghost" id="myfiles" aria-label="${t('chat.from_files')}">📁</button><input id="file" type="file" multiple class="sr" tabindex="-1">${voiceIn ? `<button class="ghost" id="mic" aria-label="${t('chat.voice')}">🎤</button>` : ''}<select id="quick" aria-label="${t('chat.quick')}"><option value="">⚡ ${t('chat.quick')}</option>${quick.map(q => `<option>${esc(lc(q))}</option>`).join('')}</select><span class="grow"></span><button id="send" class="primary">${t('chat.send')}</button></div></div></div>
  <dialog id="filepick"><h3>${t('chat.from_files')}</h3><div id="filepicklist" style="max-height:50vh;overflow:auto"></div><div class="row"><button id="filepickclose">${t('common.cancel')}</button></div></dialog>`;
  renderChips(); await openConv(id ? +id : null); if (!CH.sel.size && CH.providers.length) togglePicker(true); else $('#msg').focus();
  const pend = sessionStorage.getItem('pendingAttach'); if (pend) { sessionStorage.removeItem('pendingAttach'); try { JSON.parse(pend).forEach(f => CH.atts.push({ kind: 'file', id: f.id, name: f.name, size: f.size, isImg: /\.(png|jpe?g|gif|webp)$/i.test(f.name) })); renderAtts(); } catch { /* ignore */ } }
  const box = $('#chatbox');
  box.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return; const d = b.dataset;
    if (d.pick) togglePicker(); else if (d.pickclose) togglePicker(false); else if (d.pvopen) { CH.act = d.pvopen; togglePicker(true); } else if (d.pv) togglePv(d.pv); else if (d.act === 'pvfile') { const card = b.closest('.filecard'), old = card.querySelector('.pvframe'); if (old) { old.remove(); return; } const f = document.createElement('iframe'); f.className = 'pvframe'; f.setAttribute('sandbox', 'allow-scripts'); f.setAttribute('referrerpolicy', 'no-referrer'); f.src = '/preview.html'; const name = card.dataset.fname, code = card.querySelector('pre').textContent, html = /\.svg$/i.test(name) ? `<body style="margin:0;display:grid;place-items:center;min-height:100vh;background:#fff">${code}` : code; const onMsg = e => { if (e.source === f.contentWindow && e.data && e.data.ready) { f.contentWindow.postMessage({ html }, '*'); removeEventListener('message', onMsg); } }; addEventListener('message', onMsg); card.appendChild(f); }
  else if (d.act === 'pdffile') { const card = b.closest('.filecard'); printAsPdf(card.dataset.fname, card.querySelector('pre').textContent); }
  else if (d.act === 'dlfile' || d.act === 'savefile') { const card = b.closest('.filecard'), name = card.dataset.fname, text = card.querySelector('pre').textContent, blob = fileBlob(name, text); if (d.act === 'dlfile') saveBlob(name, blob); else { b.disabled = true; uploadFile(new File([blob], name)).then(() => toast(t('chat.file_saved', { name }))).catch(e => toast(e.message, true)).finally(() => { b.disabled = false; }); } } else if (d.act === 'copycode') { navigator.clipboard.writeText(b.closest('.cb').querySelector('pre').textContent); toast(t('common.copied')); } else if (d.act) msgAction(d.act, +d.i);
    else if (d.m !== undefined) pickModel(d.m); else if (d.rmatt) { const a = CH.atts[+d.rmatt]; a.ctl && a.ctl.abort(); CH.atts.splice(+d.rmatt, 1); renderAtts(); }
    else if (d.pf) { if (CH.atts.length >= (CFG['ai.max_attachments'] || 6)) toast(t('chat.att_max', { n: CFG['ai.max_attachments'] || 6 }), true); else CH.atts.push({ kind: 'file', id: d.pf, name: d.n, size: +d.s, isImg: /\.(png|jpe?g|gif|webp)$/i.test(d.n) }); renderAtts(); $('#filepick').close(); }
  });
  $('#modelq').oninput = drawModels; $('#modelq').onkeydown = e => { if (e.key === 'Enter' && e.target.value.trim()) pickModel(e.target.value.trim()); }; $('#freeonly').onchange = e => { LS.set('freeonly', e.target.checked); drawPicker(); };
  $('#deep') && ($('#deep').onchange = e => LS.set('deep', e.target.checked)); $('#cmp').onchange = e => { LS.set('cmp', e.target.checked); renderChips(); }; $('#sys').oninput = e => LS.set('sys', e.target.value);
  $('#persona').onchange = e => { const p = personas[e.target.value]; if (p) { $('#sys').value = p.prompt; LS.set('sys', p.prompt); } };
  $('#quick').onchange = e => { if (e.target.value) { $('#msg').value += ($('#msg').value ? '\n' : '') + e.target.value; e.target.value = ''; $('#msg').focus(); } };
  $('#attach').onclick = () => $('#file').click(); $('#file').onchange = e => { [...e.target.files].forEach(addFile); e.target.value = ''; }; $('#myfiles').onclick = () => pickMyFile().catch(er => toast(er.message, true)); $('#filepickclose').onclick = () => $('#filepick').close();
  $('#mic') && ($('#mic').onclick = voice); $('#send').onclick = send; $('#share') && ($('#share').onclick = share);
  $('#msg').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } }); $('#msg').addEventListener('input', e => { e.target.style.height = 'auto'; e.target.style.height = Math.min(200, e.target.scrollHeight) + 'px'; });
  $('#msg').addEventListener('paste', e => { const fs = [...e.clipboardData.files]; if (fs.length) { e.preventDefault(); fs.forEach(addFile); } });
  $('#exportmd').onclick = () => CH.msgs.length ? download((CH.conv.title || 'chat') + '.md', CH.msgs.map(m => `## ${m.role === 'user' ? ME.name : provName(m.provider)}\n\n${m.content}`).join('\n\n'), 'text/markdown') : toast(t('chat.empty'), true);
  $('#clearchat').onclick = async () => { if (CH.conv && CH.msgs.length && confirm(t('chat.confirm_clear'))) { await api('POST', `/api/conversations/${CH.conv.id}/clear`); CH.msgs = []; renderThread(); } };
  box.addEventListener('dragover', e => { e.preventDefault(); box.classList.add('dz'); }); box.addEventListener('dragleave', e => { if (!e.relatedTarget) box.classList.remove('dz'); }); box.addEventListener('drop', e => { e.preventDefault(); box.classList.remove('dz'); [...e.dataTransfer.files].forEach(addFile); });
  // composedPath: the clicked card may already have been re-rendered away when this runs
document.addEventListener('click', e => { const p = $('#pickpanel'); if (p && !p.hidden && !e.composedPath().some(n => n.id === 'pickpanel' || n.id === 'aipick' || (n.dataset && n.dataset.pvopen))) { p.hidden = true; renderChips(); } }); document.addEventListener('keydown', e => { const p = $('#pickpanel'); if (e.key === 'Escape' && p && !p.hidden) { p.hidden = true; renderChips(); $('#aipick') && $('#aipick').focus(); } });
}

// ---------- sidebar + settings wiring (runs once, from app.js boot) ----------
function initChatChrome() {
  $('#convq').oninput = () => { clearTimeout(initChatChrome.t); initChatChrome.t = setTimeout(() => ME && loadConvs(), 200); };
  $('#convs').addEventListener('click', e => { const b = e.target.closest('[data-cm]'); if (b) { e.stopPropagation(); const open = b.getAttribute('aria-expanded') === 'true'; closeCMenu(); if (!open) openCMenu(b); } else if (e.target.closest('a') && matchMedia('(max-width:760px)').matches) sideState(false); });
  $('#cmenu').addEventListener('click', async e => { const b = e.target.closest('[data-ca]'); if (!b) return; const id = +$('#cmenu').dataset.id, c = (CH.convList || []).find(x => x.id === id); closeCMenu(); if (!c) return;
    try { if (b.dataset.ca === 'pin') await api('PATCH', '/api/conversations/' + id, { pinned: !c.pinned }); else if (b.dataset.ca === 'rename') { const n = prompt(t('chat.rename'), c.title); if (n && n.trim()) { await api('PATCH', '/api/conversations/' + id, { title: n.trim() }); if (CH.conv && CH.conv.id === id) CH.conv.title = n.trim(); } } else if (b.dataset.ca === 'delete' && confirm(t('chat.confirm_delete'))) { await api('DELETE', '/api/conversations/' + id); if (CH.conv && CH.conv.id === id) { location.hash = '#/chat'; route(); } } loadConvs(); } catch (er) { toast(er.message, true); } });
  document.addEventListener('click', e => { if (!e.composedPath().some(n => n.id === 'cmenu' || (n.dataset && n.dataset.cm))) closeCMenu(); }); document.addEventListener('keydown', e => { if (e.key === 'Escape') closeCMenu(); });
  $('#convs').addEventListener('dblclick', async e => { const a = e.target.closest('[data-rn]'); if (!a) return; e.preventDefault(); const n = prompt(t('chat.rename'), a.title); if (n && n.trim()) { await api('PATCH', '/api/conversations/' + a.dataset.rn, { title: n.trim() }); if (CH.conv && CH.conv.id === +a.dataset.rn) CH.conv.title = n.trim(); loadConvs(); } });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') CH.msgs.forEach(m => m.ac && m.ac.abort()); if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); $('#newchat').click(); } });
  const fz = LS.get('fz', 16); document.documentElement.style.fontSize = fz + 'px'; $('#fz').value = fz; $('#fz').oninput = e => { LS.set('fz', +e.target.value); document.documentElement.style.fontSize = e.target.value + 'px'; };
  $('#temp').value = LS.get('temp', ''); $('#temp').onchange = e => LS.set('temp', e.target.value === '' ? '' : Math.min(2, Math.max(0, +e.target.value)));
  $('#settingsbtn').onclick = async () => { $('#imp').hidden = !flagOn('import_chat'); $('#expall').hidden = !flagOn('export_chat'); const on = CFG['ai.custom_instructions_enabled'] !== false; $('#instr').closest('label').hidden = $('#instrsave').hidden = !on; if (on && ME) api('GET', '/api/me/instructions').then(r => { $('#instr').value = r.instructions; $('#instr').maxLength = r.max; }).catch(() => {}); if (ME) loadMemory(); $('#settings').showModal(); };
  $('#instrsave').onclick = async () => { try { await api('PUT', '/api/me/instructions', { instructions: $('#instr').value }); toast(t('adm.saved')); } catch (e) { toast(e.message, true); } }; $('#settingsclose').onclick = () => $('#settings').close();
  $('#expall').onclick = () => { location.href = '/api/export/chats'; };
  $('#memadd').onclick = async () => { const f = $('#memnew').value.trim(); if (f.length < 3) return; try { await api('POST', '/api/me/memory', { fact: f }); $('#memnew').value = ''; loadMemory(); } catch (e) { toast(e.message, true); } };
  $('#memclear').onclick = async () => { if (confirm(t('chat.memory_clear_confirm'))) { await api('DELETE', '/api/me/memory'); loadMemory(); } };
  $('#memlist').addEventListener('click', async e => { const b = e.target.closest('[data-md]'); if (b) { await api('DELETE', '/api/me/memory/' + b.dataset.md); loadMemory(); } });
  $('#delall').onclick = async () => { if (!confirm(t('chat.confirm_delete_all'))) return; try { await api('DELETE', '/api/conversations?all=1'); $('#settings').close(); location.hash = '#/chat'; await loadConvs(); route(); toast(t('adm.saved')); } catch (e) { toast(e.message, true); } };
  $('#imp').onclick = () => $('#impfile').click();
  $('#impfile').onchange = async e => { const f = e.target.files[0]; e.target.value = ''; if (!f) return; try { const r = await api('POST', '/api/import/chats', JSON.parse(await readAs(f, 'readAsText'))); toast(t('chat.imported', { n: r.chats })); loadConvs(); } catch (er) { toast(er instanceof SyntaxError ? t('chat.bad_file') : er.message, true); } };
  $('#pwform').onsubmit = async e => { e.preventDefault(); const f = Object.fromEntries(new FormData(e.target)); try { await api('POST', '/api/auth/password', { old: f.old, password: f.new }); toast(t('chat.pw_changed')); e.target.reset(); } catch (er) { toast(er.message, true); } };
}
