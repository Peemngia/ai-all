// How-to page (#/help), per-page help/feedback shortcuts and the quick feedback dialog.
// Help text lives in the i18n files (help.<id>.t = title, help.<id>.b = body: one paragraph per line, "- " starts a bullet).
const HELP = ['start', 'chat', 'smart', 'tools', 'aifiles', 'files', 'status', 'video', 'qr', 'donate', 'feedback', 'staff', 'faq'];
const HELP_OF = { chat: 'chat', status: 'status', files: 'files', video: 'video', qr: 'qr', donate: 'donate', feedback: 'feedback', tools: 'start', roadmap: 'feedback' };   // page -> help section
const AREA_OF = { chat: 'chat', status: 'status', files: 'files', video: 'video', qr: 'qr', donate: 'donate', tools: 'tools', feedback: 'other', roadmap: 'other', help: 'other' };   // page -> feedback area
const pageName = () => location.hash.split('/')[1] || 'chat';

function helpBody(id) {
  const lines = t('help.' + id + '.b').split('\n').filter(Boolean); let out = '', list = false;
  for (const l of lines) { const b = l.startsWith('- '); if (b && !list) { out += '<ul>'; list = true; } if (!b && list) { out += '</ul>'; list = false; } out += b ? `<li>${esc(l.slice(2))}</li>` : `<p>${esc(l)}</p>`; }
  return out + (list ? '</ul>' : '');
}
async function vHelp(arg) {
  if (CFG['flag.help_page'] === false) { view().innerHTML = `<p class="wrap">${t('common.disabled')}</p>`; return; }
  const staff = ME && ['viewer', 'editor', 'admin', 'super_admin'].includes(ME.role), ids = HELP.filter(id => id !== 'staff' || staff);
  view().innerHTML = `<div class="wide stack"><div class="row"><h1 class="grow" style="margin:0">${t('nav.help')}</h1><button class="primary" id="hfb">💬 ${t('help.send_feedback')}</button></div><input id="hq" type="search" data-i18n-ph="common.search" style="width:100%;max-width:420px"><nav class="row" aria-label="${t('nav.help')}">${ids.map(id => `<a class="chip" href="#/help/${id}">${t('help.' + id + '.t')}</a>`).join('')}</nav><div id="hl" class="stack"></div><p class="muted">${t('help.shortcuts')}</p></div>`; await loadI18n(LANG);
  const draw = () => { const q = $('#hq').value.trim().toLowerCase(); $('#hl').innerHTML = ids.filter(id => !q || (t('help.' + id + '.t') + ' ' + t('help.' + id + '.b')).toLowerCase().includes(q)).map(id => `<section class="card stack" id="h-${id}"><h2 style="margin:0">${esc(t('help.' + id + '.t'))}</h2>${helpBody(id)}</section>`).join('') || `<p>${t('common.none')}</p>`; if (arg && !q) $('#h-' + arg)?.scrollIntoView({ block: 'start' }); };
  $('#hq').oninput = draw; $('#hfb').onclick = () => openFeedback('other'); draw();
}

// ---- quick feedback: a dialog that tags the report with the system it is about ----
function openFeedback(area = 'other') {
  if (!ME) return $('#login').showModal(); if (CFG['flag.feedback'] === false) return toast(t('common.disabled'), true);
  const areas = CFG['feedback.areas'] || ['other'], kinds = CFG['feedback.kinds'] || ['bug', 'feature', 'improvement']; let dlg = $('#fbdlg');
  if (!dlg) { dlg = document.createElement('dialog'); dlg.id = 'fbdlg'; document.body.appendChild(dlg); }
  dlg.innerHTML = `<div class="stack" style="min-width:min(440px,86vw)"><h2 style="margin:0">💬 ${t('help.send_feedback')}</h2><label>${t('fb.area')} <select id="fba">${areas.map(a => `<option value="${esc(a)}" ${a === area ? 'selected' : ''}>${t('area.' + a)}</option>`).join('')}</select></label><label>${t('fb.kind')} <select id="fbk">${kinds.map(k => `<option value="${esc(k)}" ${k === 'bug' ? 'selected' : ''}>${t('fb.' + k)}</option>`).join('')}</select></label><input id="fbt" maxlength="${CFG['feedback.title_max'] || 120}" placeholder="${t('fb.title')}"><textarea id="fbb" rows="5" placeholder="${t('help.fb_hint')}"></textarea><div class="row"><button class="primary" id="fbs">${t('common.submit')}</button><button id="fbc">${t('common.cancel')}</button></div></div>`;
  dlg.showModal(); $('#fbc').onclick = () => dlg.close(); $('#fbt').focus();
  $('#fbs').onclick = async () => { const title = $('#fbt').value.trim(), body = $('#fbb').value.trim(); if (title.length < 4 || !body) return toast(t('help.fb_short'), true);
    try { await api('POST', '/api/feedback', { kind: $('#fbk').value, area: $('#fba').value, title, body: body + `\n\n[page: ${location.hash || '#/'} · ${LANG} · ${screen.width}x${screen.height}]` }); dlg.close(); toast(t('help.fb_thanks')); } catch (e) { toast(e.message, true); } };
}

// ---- shortcuts: "?" and "💬" row on every page except chat, plus entries in the account menu ----
function helpRow() {
  const n = pageName(); if (n === 'chat' || n === 'help' || !view().firstElementChild) return;
  $('#helprow')?.remove(); view().insertAdjacentHTML('afterbegin', `<div id="helprow" class="row" style="justify-content:flex-end;gap:6px;max-width:1100px;margin:6px auto -6px"><a class="chip" href="#/help/${HELP_OF[n] || 'start'}">❓ ${t('help.this_page')}</a><button class="chip" id="hrfb">💬 ${t('help.feedback_page')}</button></div>`);
  $('#hrfb').onclick = () => openFeedback(AREA_OF[n] || 'other');
}
