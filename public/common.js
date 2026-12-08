// Shared by client and admin: API wrapper, i18n, theme, helpers. (No inline scripts: CSP-safe.)
const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cookie = n => (document.cookie.split('; ').find(c => c.startsWith(n + '=')) || '').split('=')[1] || '';
let CFG = {}, DICT = {}, LANG = localStorage.getItem('lang') || 'th';
async function api(method, path, body, opts = {}) {
  const raw = body instanceof Blob || body instanceof ArrayBuffer || body instanceof Uint8Array;
  const r = await fetch(path, { method, signal: opts.signal, headers: { ...(body && !raw ? { 'Content-Type': 'application/json' } : {}), 'x-csrf-token': decodeURIComponent(cookie('csrf')), ...(opts.headers || {}) }, body: body == null ? undefined : raw ? body : JSON.stringify(body) });
  const ct = r.headers.get('content-type') || '', data = ct.includes('json') ? await r.json() : await r.text();
  if (!r.ok) throw Object.assign(new Error((data && data.error) || r.statusText), { status: r.status });
  return data;
}
async function loadI18n(lang = LANG) { LANG = lang; localStorage.setItem('lang', lang); document.documentElement.lang = lang; DICT = await (await fetch(`/i18n/${lang}.json`)).json(); $$('[data-i18n]').forEach(e => e.textContent = t(e.dataset.i18n)); $$('[data-i18n-ph]').forEach(e => e.placeholder = t(e.dataset.i18nPh)); $$('[data-i18n-al]').forEach(e => e.setAttribute('aria-label', t(e.dataset.i18nAl))); }
const t = (k, vars = {}) => String(DICT[k] ?? k).replace(/\{(\w+)\}/g, (_, v) => vars[v] ?? '');
const fmtDate = ts => new Date(ts * 1000).toLocaleString(LANG === 'th' ? 'th-TH' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' });
const fmtBytes = n => n >= 2 ** 30 ? (n / 2 ** 30).toFixed(2) + ' GB' : n >= 2 ** 20 ? (n / 2 ** 20).toFixed(1) + ' MB' : (n / 1024).toFixed(0) + ' KB';
function applyTheme(name) {
  const T = Themes.themes, tk = name === 'light' ? { ...T.light, bg: CFG['theme.bg'] || T.light.bg, text: CFG['theme.text'] || T.light.text, accent: CFG['theme.accent'] || T.light.accent } : T[name] || T.light;
  const r = document.documentElement.style; for (const [k, v] of Object.entries(tk)) r.setProperty('--' + k, v);
  r.setProperty('--radius', (CFG['theme.radius_px'] || 12) + 'px'); r.setProperty('--sidebar', name === 'light' ? (CFG['theme.sidebar_bg'] || '#ECEAE3') : tk.surface);
  document.documentElement.dataset.theme = name; localStorage.setItem('theme', name);
}
function toast(msg, bad) { const d = document.createElement('div'); d.className = 'toast' + (bad ? ' bad' : ''); d.textContent = msg; d.setAttribute('role', 'status'); document.body.append(d); setTimeout(() => d.remove(), 3500); }
async function boot() { CFG = (await api('GET', '/api/config')).settings; if (!localStorage.getItem('lang')) LANG = CFG['app.default_lang'] || 'th'; await loadI18n(LANG); applyTheme(localStorage.getItem('theme') || (CFG['theme.mono_default'] === 'bw' ? 'mono-bw' : 'light')); document.title = LANG === 'th' ? CFG['app.name_th'] : CFG['app.name']; }
// Status / price badges shared by the chat picker, the status page, the catalogue and Admin. Green/red appear ONLY as working / not working.
const stBadge = s => `<span class="sb ${esc(s)}"><i></i>${t('ai.state.' + s)}</span>`;
const priceBadge = (p, note) => `<span class="badge pr ${esc(p)}"${note ? ` title="${esc(note)}"` : ''}>${t('ai.price.' + p)}</span>`;
