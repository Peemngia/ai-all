// Tools the AI can call while answering. Provider-independent protocol (works with any model, not just ones with native function calling):
// the model replies with a fenced block ```tool:NAME + JSON arguments, the server runs it and feeds the result back, then the model continues.
const http = require('http'), https = require('https'), dns = require('dns').promises, net = require('net'), fs = require('fs');

// ---------------- network safety (fetch_url / web_search must never reach this machine's private network) ----------------
function isPrivateIp(ip) {
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase(); if (l === '::' || l === '::1') return true; if (/^f[cd]/.test(l) || /^fe[89ab]/.test(l) || /^ff/.test(l)) return true;
    const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(l); return m ? isPrivateIp(m[1]) : false;
  }
  const p = ip.split('.').map(Number); if (p.length !== 4 || p.some(n => !(n >= 0 && n <= 255))) return true;
  const [a, b] = p; return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0 && p[2] === 0) || (a === 198 && (b === 18 || b === 19));
}
async function resolveSafe(host, allowPrivate) {
  const h = host.replace(/^\[|\]$/g, ''), addrs = net.isIP(h) ? [{ address: h, family: net.isIP(h) }] : await dns.lookup(h, { all: true });
  if (!addrs.length) throw new Error('host not found');
  if (!allowPrivate && addrs.some(a => isPrivateIp(a.address))) throw new Error('blocked: that address is on a private network');
  return addrs[0];
}
// GET/POST that pins the connection to the address we validated (no DNS-rebinding gap), follows <=3 redirects re-checking each hop, caps size and time.
async function safeGet(urlStr, { method = 'GET', body = null, headers = {}, timeoutMs = 12000, maxBytes = 2 * 2 ** 20, allowPrivate = false, hops = 0 } = {}) {
  let u; try { u = new URL(urlStr); } catch { throw new Error('invalid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('only http(s) URLs are allowed'); if (u.username || u.password) throw new Error('URLs with credentials are not allowed');
  const addr = await resolveSafe(u.hostname, allowPrivate), mod = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request({ protocol: u.protocol, hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, method, timeout: timeoutMs, servername: net.isIP(u.hostname) ? undefined : u.hostname,
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; FreeAIPlatform/0.5)', accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.5', ...headers, ...(body ? { 'content-length': Buffer.byteLength(body) } : {}) },
      lookup: (h, o, cb) => o && o.all ? cb(null, [{ address: addr.address, family: addr.family }]) : cb(null, addr.address, addr.family) }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) { res.resume(); if (hops >= 3) return reject(new Error('too many redirects')); const nu = new URL(res.headers.location, u); return safeGet(nu.toString(), { method: 'GET', timeoutMs, maxBytes, allowPrivate: allowPrivate && nu.hostname === u.hostname, hops: hops + 1 }).then(resolve, reject); } // private targets stay allowed only for the same trusted host
      const chunks = []; let n = 0; res.on('data', d => { n += d.length; if (n > maxBytes) { res.destroy(); return resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), truncated: true }); } chunks.push(d); });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), truncated: false })); res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('request timed out'))); req.on('error', reject); if (body) req.write(body); req.end();
  });
}
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-', hellip: '...', rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"' };
const decode = s => s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => e[0] === '#' ? String.fromCodePoint(parseInt(e[1] === 'x' || e[1] === 'X' ? e.slice(2) : e.slice(1), e[1] === 'x' || e[1] === 'X' ? 16 : 10) || 32) : (ENT[e.toLowerCase()] ?? m));
function htmlToText(html) {
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html) || [])[1];
  const t = html.replace(/<(script|style|noscript|svg|head|template|iframe)[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<\/(p|div|section|article|li|tr|h[1-6]|br|ul|ol|table|blockquote|pre)>|<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ');
  return { title: title ? decode(title).replace(/\s+/g, ' ').trim() : '', text: decode(t).replace(/[ \t\f\v]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim() };
}

// ---------------- calculator: a real expression parser (no eval) ----------------
function calc(expr) {
  const src = String(expr || '').replace(/×/g, '*').replace(/÷/g, '/').replace(/(\d),(?=\d{3}(?!\d))/g, '$1'); // 1,000 -> 1000, but max(3,9) keeps its comma if (src.length > 300) throw new Error('expression too long');
  const toks = []; const re = /\s*(\d+\.?\d*(?:e[+-]?\d+)?|\.\d+|[a-z_][a-z0-9_]*|\*\*|[-+*/%^(),])/giy; let m, last = 0;
  while ((m = re.exec(src))) { toks.push(m[1]); last = re.lastIndex; } if (src.slice(last).trim()) throw new Error('unexpected character near "' + src.slice(last).trim().slice(0, 10) + '"');
  let i = 0, depth = 0; const F = { sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs, sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan, ln: Math.log, log: Math.log10, log2: Math.log2, exp: Math.exp, round: Math.round, floor: Math.floor, ceil: Math.ceil, min: Math.min, max: Math.max, pow: Math.pow, sign: Math.sign, fact: n => { if (n < 0 || n > 170 || n % 1) throw new Error('fact needs an integer 0..170'); let r = 1; for (let k = 2; k <= n; k++) r *= k; return r; } };
  const C = { pi: Math.PI, e: Math.E, tau: 2 * Math.PI };
  const peek = () => toks[i], next = () => toks[i++];
  function prim() {
    const t = next(); if (t === undefined) throw new Error('unexpected end');
    if (t === '(') { if (++depth > 40) throw new Error('too deeply nested'); const v = add(); if (next() !== ')') throw new Error('missing )'); depth--; return v; }
    if (t === '-') return -pow(); if (t === '+') return pow();
    if (/^[\d.]/.test(t)) return Number(t);
    const k = t.toLowerCase(); if (peek() === '(') { next(); const args = []; if (peek() !== ')') { do args.push(add()); while (peek() === ',' && next()); } if (next() !== ')') throw new Error('missing )'); if (!Object.hasOwn(F, k)) throw new Error('unknown function ' + t); return F[k](...args); }
    if (Object.hasOwn(C, k)) return C[k]; throw new Error('unknown name ' + t);
  }
  function pow() { const b = prim(); if (peek() === '^' || peek() === '**') { next(); return Math.pow(b, pow()); } return b; }
  function mul() { let v = pow(); while (['*', '/', '%'].includes(peek())) { const o = next(), r = pow(); v = o === '*' ? v * r : o === '/' ? v / r : v % r; } return v; }
  function add() { let v = mul(); while (peek() === '+' || peek() === '-') { const o = next(), r = mul(); v = o === '+' ? v + r : v - r; } return v; }
  const v = add(); if (i < toks.length) throw new Error('unexpected "' + toks[i] + '"'); if (!Number.isFinite(v)) throw new Error('result is not a finite number');
  return Number.isInteger(v) && Math.abs(v) < 1e21 ? String(v) : String(Number(v.toPrecision(14)));
}

// ---------------- tool registry ----------------
const TEXT_EXT = new Set(['txt', 'md', 'csv', 'tsv', 'json', 'xml', 'html', 'htm', 'log', 'srt', 'vtt', 'yaml', 'yml', 'ini', 'toml', 'py', 'js', 'ts', 'css', 'sql', 'sh', 'bat', 'java', 'c', 'cpp', 'go', 'rs']);
const clip = (s, n) => s.length > n ? s.slice(0, n) + `\n...[truncated, ${s.length - n} more characters]` : s;
const strArg = (a, k, max = 500) => { const v = a && a[k]; if (typeof v !== 'string' || !v.trim()) throw new Error(`argument "${k}" (string) is required`); return v.trim().slice(0, max); };

const TOOLS = {
  calculator: { arg: '{"expression": "(12.5*8)/3 + sqrt(144)"}', desc: 'exact arithmetic (+ - * / % ^, sqrt, sin, cos, ln, log, round, min, max, pi, e, fact). Use it for any non-trivial calculation instead of computing in your head.', run: async a => calc(strArg(a, 'expression', 300)) },
  datetime: { arg: '{"timezone": "Asia/Bangkok"}', desc: 'the current date and time (timezone optional, IANA name).', run: async a => { const tz = typeof a.timezone === 'string' && /^[A-Za-z_]+(\/[A-Za-z_+\-0-9]+){0,2}$/.test(a.timezone) ? a.timezone : undefined, now = new Date(); let f; try { f = new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeStyle: 'long', timeZone: tz }).format(now); } catch { f = now.toISOString(); } return `${f}\nISO: ${now.toISOString()}`; } },
  web_search: { arg: '{"query": "latest Node.js LTS version"}', desc: 'search the web; returns titles, URLs and snippets. Use for anything recent, factual or that you are unsure about, then fetch_url the best result.', run: async (a, x) => webSearch(strArg(a, 'query', 200), x) },
  fetch_url: { arg: '{"url": "https://example.com/page"}', desc: 'download a public web page and return its readable text (up to a size limit).', run: async (a, x) => fetchUrl(strArg(a, 'url', 2000), x) },
  read_file: { arg: '{"name": "notes.txt", "offset": 0, "length": 8000}', desc: "read ANY file from the user's My Files in pieces: text, code, logs, Word, Excel, PowerPoint, PDF, zip/tar archives, OpenDocument ... Raise offset to continue through a big file (video/audio only give metadata).", run: async (a, x) => readFile(a, x) },
  remember: { arg: '{"fact": "The user prefers short answers and lives in Chiang Mai"}', desc: 'save a durable fact about the user (preference, name, project, constraint) so future chats know it. Only when the user states something worth keeping.', run: async (a, x) => remember(strArg(a, 'fact', 300), x) },
};

async function fetchUrl(url, { S }) {
  const max = S.get('tools.fetch_max_chars'), r = await safeGet(url, { timeoutMs: S.get('tools.fetch_timeout_ms'), allowPrivate: S.get('tools.allow_private_hosts') });
  if (r.status >= 400) throw new Error('HTTP ' + r.status); const ct = String(r.headers['content-type'] || '');
  if (!/text\/|json|xml|javascript/i.test(ct)) throw new Error('not a text page (' + (ct.split(';')[0] || 'unknown type') + ')');
  const raw = r.body.toString('utf8'), h = /html/i.test(ct) ? htmlToText(raw) : { title: '', text: raw.trim() };
  return clip(`URL: ${url}${h.title ? '\nTitle: ' + h.title : ''}\n\n${h.text}`, max) + (r.truncated ? '\n[page was cut at the download limit]' : '');
}
async function webSearch(q, { S }) {
  const engine = S.get('tools.search_engine'), to = S.get('tools.fetch_timeout_ms'); let items = [];
  if (engine === 'searxng') {
    const base = String(S.get('tools.searxng_url') || '').replace(/\/+$/, ''); if (!base) throw new Error('SearXNG URL is not configured (Admin -> Smart AI)');
    const r = await safeGet(`${base}/search?q=${encodeURIComponent(q)}&format=json`, { timeoutMs: to, allowPrivate: true, headers: { accept: 'application/json' } }); if (r.status !== 200) throw new Error('search engine answered HTTP ' + r.status);
    items = (JSON.parse(r.body.toString('utf8')).results || []).slice(0, 8).map(x => ({ title: x.title, url: x.url, snippet: x.content }));
  } else {
    const r = await safeGet('https://html.duckduckgo.com/html/', { method: 'POST', body: 'q=' + encodeURIComponent(q), headers: { 'content-type': 'application/x-www-form-urlencoded' }, timeoutMs: to }); if (r.status !== 200) throw new Error('search engine answered HTTP ' + r.status);
    const html = r.body.toString('utf8'), re = /<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>)?/g; let m;
    while ((m = re.exec(html)) && items.length < 8) { let href = decode(m[1]); const u = /[?&]uddg=([^&]+)/.exec(href); if (u) href = decodeURIComponent(u[1]); else if (href.startsWith('//')) href = 'https:' + href; if (!/^https?:/.test(href)) continue; items.push({ title: decode(m[2].replace(/<[^>]+>/g, '')).trim(), url: href, snippet: m[3] ? decode(m[3].replace(/<[^>]+>/g, '')).trim() : '' }); }
  }
  items = items.filter(x => x.url);
  if (!items.length) return 'No results found. Try different keywords.';
  return items.map((x, i) => `${i + 1}. ${x.title || x.url}\n   ${x.url}${x.snippet ? '\n   ' + String(x.snippet).slice(0, 300) : ''}`).join('\n');
}
async function readFile(a, { app, db, S, user }) {
  const X = require('./extract'), name = strArg(a, 'name', 200), off = Math.max(0, Math.trunc(+a.offset || 0)), len = Math.min(S.get('tools.read_file_max_chars'), Math.max(20, Math.trunc(+a.length || 8000)));
  const rows = db.prepare("SELECT id,filename,size,path FROM uploads WHERE user_id=? AND status='complete' AND deleted_at IS NULL ORDER BY created_at DESC").all(user.id);
  const f = rows.find(r => r.filename === name) || rows.find(r => r.filename.toLowerCase() === name.toLowerCase());
  if (!f) throw new Error('no file named "' + name + '". Files available: ' + (rows.slice(0, 20).map(r => r.filename).join(', ') || '(none)'));
  if (!f.path || !app.inRoots(f.path)) throw new Error('file is not available');
  // trust the file on disk, not the size stored in the database row
  const fd = fs.openSync(f.path, 'r'); let head; try { f.size = fs.fstatSync(fd).size; head = Buffer.alloc(Math.min(f.size, 65536)); fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
  const container = (head[0] === 0x50 && head[1] === 0x4b) || head.toString('latin1', 0, 5) === '%PDF-' || (head[0] === 0x1f && head[1] === 0x8b) || head.toString('latin1', 0, 5) === '{\\rtf', plain = !container && !/\.(docx|xlsx|pptx|odt|ods|odp|epub|rtf|tar|zip)$/i.test(f.filename) && X.decodeText(head) != null;
  if (plain) { // plain text of any extension: page through it by byte offset, so even multi-GB logs work
    const fd2 = fs.openSync(f.path, 'r'); try { const buf = Buffer.alloc(Math.min(len * 4, 1 << 20)), start = Math.min(off, f.size), n = fs.readSync(fd2, buf, 0, buf.length, start), text = (X.decodeText(buf.subarray(0, n)) ?? buf.subarray(0, n).toString('latin1')).slice(0, len), used = Buffer.byteLength(text);
      return `File: ${f.filename} (${f.size} bytes, text). Showing bytes from offset ${start}: ${used} bytes${start + used < f.size ? `. More remains: call read_file again with offset ${start + used}.` : ' (end of file).'}\n\n${text}`; } finally { fs.closeSync(fd2); }
  }
  const c = await X.cachedText(app, f); if (c.kind === 'image' && !c.text) return `File: ${f.filename} is an image (${f.size} bytes). It has no text to read here; the user can attach it to the chat so the model can look at it.`;
  const start = Math.min(off, c.text.length), text = c.text.slice(start, start + len), end = start + text.length;
  return `File: ${f.filename} (${c.kind}, ${c.total} characters of extractable content). Showing characters ${start}-${end}${end < c.text.length ? `. More remains: call read_file again with offset ${end}.` : ' (end).'}${c.notes.length ? '\nNote: ' + c.notes.join('; ') : ''}\n\n${text}`;
}
async function remember(fact, { db, S, user }) {
  if (!S.get('ai.memory_enabled')) throw new Error('memory is turned off');
  const n = db.prepare('SELECT COUNT(*) n FROM user_memory WHERE user_id=?').get(user.id).n; if (db.prepare('SELECT 1 FROM user_memory WHERE user_id=? AND lower(fact)=lower(?)').get(user.id, fact)) return 'Already remembered.';
  if (n >= S.get('ai.memory_max')) throw new Error('memory is full (' + n + ' facts); the user can delete some in Settings');
  db.prepare('INSERT INTO user_memory(user_id,fact) VALUES(?,?)').run(user.id, fact); return 'Remembered.';
}

const enabled = S => S.get('tools.enabled') ? Object.keys(TOOLS).filter(k => S.get('tools.' + k) && (k !== 'remember' || S.get('ai.memory_enabled'))) : [];
function promptFor(S) {
  const names = enabled(S); if (!names.length) return '';
  return ['You can use tools. To call one, reply with ONLY a fenced block and nothing after it, for example:', '```tool:' + names[0], TOOLS[names[0]].arg, '```',
    `The system runs it and sends you the result; then you continue (you may call up to ${S.get('tools.max_steps') - 1 || 1} tools in one answer). Use a tool whenever it makes the answer more accurate: maths -> calculator, recent or uncertain facts -> web_search then fetch_url on the best result, current date -> datetime, the user's files -> read_file. Do not call tools for things you already know well. Never invent a tool result. After you have what you need, answer the user normally and mention your sources when you searched.`,
    'Available tools:', ...names.map(k => `- ${k} ${TOOLS[k].arg}: ${TOOLS[k].desc}`)].join('\n');
}
// first complete ```tool:NAME block in a text (null if none). args={_error} when the JSON is broken, so the model can retry.
function parseCall(text) {
  const m = /```tool:([a-z_]+)[ \t]*\r?\n([\s\S]*?)```/.exec(text); if (!m) return null; let args = {}; const raw = m[2].trim();
  if (raw) { try { args = JSON.parse(raw); } catch { const j = /\{[\s\S]*\}/.exec(raw); try { args = j ? JSON.parse(j[0]) : { _error: 'arguments must be a JSON object' }; } catch { args = { _error: 'arguments must be valid JSON' }; } } }
  return { name: m[1], args: args && typeof args === 'object' && !Array.isArray(args) ? args : { _error: 'arguments must be a JSON object' }, start: m.index, end: m.index + m[0].length };
}
async function run(name, args, ctx) {
  if (!enabled(ctx.S).includes(name)) return { ok: false, text: `Tool "${name}" is not available. Available: ${enabled(ctx.S).join(', ') || 'none'}.` };
  if (args && args._error) return { ok: false, text: 'Bad tool call: ' + args._error };
  try { return { ok: true, text: clip(String(await TOOLS[name].run(args, ctx)), 24000) }; } catch (e) { return { ok: false, text: 'Tool error: ' + String(e.message || e).slice(0, 300) }; }
}
module.exports = { TOOLS, enabled, promptFor, parseCall, run, calc, safeGet, isPrivateIp, htmlToText };
