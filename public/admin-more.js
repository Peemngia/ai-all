// Admin tabs: Uploads (big-file limits), Smart AI (quality switches + answer ratings), System check.
const fmtB = n => n >= 2 ** 30 ? (n / 2 ** 30).toFixed(n % 2 ** 30 ? 2 : 0) + ' GB' : n >= 2 ** 20 ? Math.round(n / 2 ** 20) + ' MB' : n >= 1024 ? Math.round(n / 1024) + ' KB' : n + ' B';
const setKeys = changes => api('PUT', '/api/admin/settings', changes);
async function getSettings() { const all = await api('GET', '/api/admin/settings'); return Object.fromEntries(all.map(s => [s.key, s.value])); }

async function tUploads() {
  const S = await getSettings(), d = await api('GET', '/api/admin/diagnostics'), ad = can('admin'), unit = v => v >= 2 ** 30 && v % 2 ** 30 === 0 ? 'GB' : 'MB', amt = (v, u) => u === 'GB' ? v / 2 ** 30 : Math.round(v / 2 ** 20);
  const size = (id, key) => { const u = unit(S[key]); return `<div class="row"><input id="${id}" type="number" min="1" step="any" value="${amt(S[key], u)}" style="width:9em"><select id="${id}u" aria-label="unit"><option ${u === 'MB' ? 'selected' : ''}>MB</option><option ${u === 'GB' ? 'selected' : ''}>GB</option><option>TB</option></select></div>`; };
  const disk = d.disk ? `<div class="card stack"><b>${t('up.disk')}</b><div class="goalbar"><i style="width:${Math.round((1 - d.disk.free / d.disk.total) * 100)}%"></i></div><small class="muted">${fmtB(d.disk.free)} ${t('up.free_of')} ${fmtB(d.disk.total)} · ${t('up.data_used')} ${fmtB(d.data_bytes)}</small></div>` : '';
  pane().innerHTML = `${disk}<div class="card stack" style="margin-top:10px"><b>${t('up.limits')}</b><p class="muted" style="margin:0">${t('up.note')}</p>
    <label>${t('up.max_file')}${size('um', 'upload.max_bytes')}</label><small class="muted">${t('up.now')}: ${fmtB(S['upload.max_bytes'])}</small>
    <label>${t('up.quota')}${size('uq', 'upload.per_user_quota_bytes')}</label>
    <label>${t('up.chunk')} <input id="uc" type="number" min="1" max="64" value="${Math.round(S['upload.chunk_bytes'] / 2 ** 20)}" style="width:7em"> MB <small class="muted">${t('up.chunk_note')}</small></label>
    <label>${t('up.parallel')} <input id="up" type="number" min="1" max="8" value="${S['upload.parallel_chunks']}" style="width:6em"></label>
    <label class="row"><input type="checkbox" id="uall" ${S['upload.allow_all_ext'] ? 'checked' : ''}><span><b>${t('up.allow_all')}</b><br><small class="muted">${t('up.allow_all_n')}</small></span></label>
    <label>${t('up.ext')}<textarea id="ue" rows="3" style="width:100%">${esc((S['upload.allowed_ext'] || []).join(', '))}</textarea></label><small class="muted">${t('up.ext_note')}</small>
    <label>${t('up.blocked')}<textarea id="ub" rows="2" style="width:100%">${esc((S['upload.blocked_ext'] || []).join(', '))}</textarea></label><small class="muted">${t('up.blocked_note')}</small>
    <label><input type="checkbox" id="ur" ${S['upload.require_free_space'] ? 'checked' : ''}> ${t('up.require_space')}</label>
    <div class="row"><button class="primary" id="usave" ${ad ? '' : 'disabled'}>${t('common.save')}</button></div></div>
    <div class="card stack" style="margin-top:10px"><b>${t('up.attach_title')}</b><p class="muted" style="margin:0">${t('up.attach_note')}</p>
    <div class="fgrid"><label>${t('up.max_images')} <input id="a1" type="number" min="0" value="${S['ai.max_attachments']}"></label><label>${t('up.img_mb')} <input id="a2" type="number" min="1" value="${Math.round(S['ai.max_image_bytes'] / 2 ** 20)}"></label><label>${t('up.pdf_mb')} <input id="a3" type="number" min="1" value="${Math.round(S['ai.max_pdf_bytes'] / 2 ** 20)}"></label><label>${t('up.text_mb')} <input id="a4" type="number" min="1" value="${Math.round(S['ai.max_text_bytes'] / 2 ** 20)}"></label><label>${t('up.chars')} <input id="a5" type="number" min="1000" value="${S['ai.max_text_chars']}"></label><label>${t('up.frames')} <input id="a6" type="number" min="0" max="16" value="${S['ai.video_frames']}"></label><label class="row"><input type="checkbox" id="a7" ${S['ai.extract_files'] ? 'checked' : ''}> ${t('up.extract')}</label></div>
    <div class="row"><button class="primary" id="asave" ${ad ? '' : 'disabled'}>${t('common.save')}</button></div></div>`;
  const bytes = (id, def) => { const v = parseFloat($('#' + id).value), u = $('#' + id + 'u').value; if (!(v > 0)) throw new Error(t('up.bad_number')); return Math.round(v * { MB: 2 ** 20, GB: 2 ** 30, TB: 2 ** 40 }[u]); };
  $('#usave').onclick = guard(async () => { const ext = $('#ue').value.split(/[\s,]+/).map(x => x.replace(/^\./, '').toLowerCase()).filter(Boolean);
    await setKeys([{ key: 'upload.max_bytes', value: bytes('um') }, { key: 'upload.per_user_quota_bytes', value: bytes('uq') }, { key: 'upload.chunk_bytes', value: Math.round(+$('#uc').value * 2 ** 20) }, { key: 'upload.parallel_chunks', value: +$('#up').value }, { key: 'upload.allowed_ext', value: ext }, { key: 'upload.allow_all_ext', value: $('#uall').checked }, { key: 'upload.blocked_ext', value: $('#ub').value.split(/[\s,]+/).map(x => x.replace(/^\./, '').toLowerCase()).filter(Boolean) }, { key: 'upload.require_free_space', value: $('#ur').checked }]); toast(t('adm.saved')); tUploads(); });
  $('#asave').onclick = guard(async () => { await setKeys([{ key: 'ai.max_attachments', value: +$('#a1').value }, { key: 'ai.max_image_bytes', value: +$('#a2').value * 2 ** 20 }, { key: 'ai.max_pdf_bytes', value: +$('#a3').value * 2 ** 20 }, { key: 'ai.max_text_bytes', value: +$('#a4').value * 2 ** 20 }, { key: 'ai.max_text_chars', value: +$('#a5').value }, { key: 'ai.video_frames', value: +$('#a6').value }, { key: 'ai.extract_files', value: $('#a7').checked }]); toast(t('adm.saved')); });
}

async function tSmart() {
  const S = await getSettings(), f = await api('GET', '/api/admin/answer-feedback'), ad = can('admin');
  const sw = (k, label, note) => `<label class="row" style="align-items:flex-start"><input type="checkbox" data-k="${k}" ${S[k] ? 'checked' : ''}><span><b>${t(label)}</b><br><small class="muted">${t(note)}</small></span></label>`;
  pane().innerHTML = `<div class="card stack"><b>${t('sm.title')}</b>${sw('ai.smart_enabled', 'sm.smart', 'sm.smart_n')}${sw('ai.file_output', 'sm.files', 'sm.files_n')}${sw('ai.deep_enabled', 'sm.deep', 'sm.deep_n')}${sw('ai.custom_instructions_enabled', 'sm.instr', 'sm.instr_n')}${sw('ai.ai_titles', 'sm.titles', 'sm.titles_n')}${sw('ai.answer_rating', 'sm.rating', 'sm.rating_n')}
    <label>${t('sm.prompt')}<textarea data-k="ai.smart_prompt" rows="7" style="width:100%" placeholder="${t('sm.prompt_ph')}">${esc(S['ai.smart_prompt'])}</textarea></label>
    <label>${t('sm.base')}<textarea data-k="ai.system_prompt" rows="3" style="width:100%">${esc(S['ai.system_prompt'])}</textarea></label>
    <label>${t('sm.history')} <input data-k="ai.history_messages" type="number" min="2" max="200" value="${S['ai.history_messages']}" style="width:6em"> <small class="muted">${t('sm.history_n')}</small></label>
    <div class="row"><button class="primary" id="smsave" ${ad ? '' : 'disabled'}>${t('common.save')}</button></div></div>
    <div class="card stack" style="margin-top:10px"><b>${t('ag.title')}</b><p class="muted" style="margin:0">${t('ag.note')}</p>
      ${sw('tools.enabled', 'ag.tools', 'ag.tools_n')}${['calculator', 'datetime', 'web_search', 'fetch_url', 'read_file', 'remember'].map(k => sw('tools.' + k, 'ag.t_' + k, 'ag.t_' + k + '_n')).join('')}
      ${sw('ai.memory_enabled', 'ag.memory', 'ag.memory_n')}${sw('ai.summarize_long_chats', 'ag.summary', 'ag.summary_n')}${sw('ai.deep_plan', 'ag.plan', 'ag.plan_n')}${sw('tools.allow_private_hosts', 'ag.private', 'ag.private_n')}
      <div class="fgrid"><label>${t('ag.search_engine')} <select data-k="tools.search_engine"><option value="duckduckgo" ${S['tools.search_engine'] === 'duckduckgo' ? 'selected' : ''}>DuckDuckGo (no key)</option><option value="searxng" ${S['tools.search_engine'] === 'searxng' ? 'selected' : ''}>SearXNG</option></select></label>
      <label>${t('ag.searxng')} <input data-k="tools.searxng_url" value="${esc(S['tools.searxng_url'])}" placeholder="https://searx.example.org"></label>
      <label>${t('ag.max_steps')} <input data-k="tools.max_steps" type="number" min="1" max="12" value="${S['tools.max_steps']}"></label>
      <label>${t('ag.fetch_chars')} <input data-k="tools.fetch_max_chars" type="number" min="1000" value="${S['tools.fetch_max_chars']}"></label>
      <label>${t('ag.memory_max')} <input data-k="ai.memory_max" type="number" min="1" max="500" value="${S['ai.memory_max']}"></label>
      <label>${t('ag.think_tokens')} <input data-k="ai.deep_think_tokens" type="number" min="200" value="${S['ai.deep_think_tokens']}"></label></div>
      <div class="row"><button class="primary" id="agsave" ${ad ? '' : 'disabled'}>${t('common.save')}</button></div></div>
    <div class="card stack" style="margin-top:10px"><b>${t('sm.ratings')}</b><div style="overflow:auto"><table>${th(t('adm.provider'), t('adm.model'), '👍', '👎')}<tbody>${f.summary.map(r => `<tr><td>${esc(r.provider || '-')}</td><td>${esc(r.model || '-')}</td><td>${r.up}</td><td>${r.down}</td></tr>`).join('') || `<tr><td colspan="4">${t('common.none')}</td></tr>`}</tbody></table></div></div>
    <div class="card stack" style="margin-top:10px"><div class="row"><b class="grow">${t('sm.recent')}</b><select id="smf"><option value="">${t('fb.all')}</option><option value="-1">👎</option><option value="1">👍</option></select></div><div id="smrows" class="stack"></div></div>`;
  const rows = rs => $('#smrows').innerHTML = rs.map(r => `<div class="card"><div class="muted">${r.rating > 0 ? '👍' : '👎'} ${esc(r.provider || '')} · ${esc(r.model || '')} · ${esc(r.email)} · ${fmtDate(r.created_at)}</div>${r.comment ? `<div><b>${esc(r.comment)}</b></div>` : ''}<div class="muted" style="white-space:pre-wrap">${esc(r.answer)}</div></div>`).join('') || `<p class="muted">${t('common.none')}</p>`; rows(f.rows);
  $('#smf').onchange = guard(async e => rows((await api('GET', '/api/admin/answer-feedback?rating=' + e.target.value)).rows));
  $('#agsave').onclick = $('#smsave').onclick = guard(async () => { await setKeys($$('[data-k]').map(i => ({ key: i.dataset.k, value: i.type === 'checkbox' ? i.checked : i.type === 'number' ? +i.value : i.value }))); toast(t('adm.saved')); });
}

async function tCheck() {
  const d = await api('GET', '/api/admin/diagnostics'), up = s => `${Math.floor(s / 86400)}d ${Math.floor(s % 86400 / 3600)}h ${Math.floor(s % 3600 / 60)}m`;
  pane().innerHTML = `<div class="kpis small">${[['chk.version', d.version], ['chk.uptime', up(d.uptime_sec)], ['chk.memory', d.memory_mb + ' MB'], ['chk.platform', d.platform], ['up.max_file', fmtB(d.upload_limit)]].map(([k, v]) => `<div class="card"><div class="muted">${t(k)}</div><b>${esc(v)}</b></div>`).join('')}</div>
  <div class="card stack" style="margin-top:10px"><div class="row"><b class="grow">${t('chk.title')}</b><button id="chkre">⟳ ${t('status.refresh')}</button>${d.checks.find(c => c.id === 'backup' && /^last backup|FAILED|waiting/.test(c.detail)) ? `<button id="bknow">☁ ${t('chk.backup_now')}</button>` : ''}</div>${d.checks.map(c => `<div class="row"><span class="sb ${c.ok ? 'up' : c.optional ? 'unknown' : 'down'}"><i></i>${c.ok ? t('chk.ok') : c.optional ? t('chk.optional') : t('chk.fix')}</span><b style="min-width:9em">${t('chk.' + c.id)}</b><span class="muted">${esc(c.detail)}</span></div>`).join('')}<p class="muted" style="margin:0">${t('chk.note')}</p></div>`;
  $('#chkre').onclick = guard(tCheck); $('#bknow') && ($('#bknow').onclick = guard(async () => { $('#bknow').disabled = true; try { await api('POST', '/api/admin/backup-now'); toast(t('adm.saved')); } finally { tCheck(); } }));
}
