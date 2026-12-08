// "Smarter AI": the instructions every chat starts with, built per request. Providers differ in how well they follow a bare
// "You are a helpful assistant", so we give them a quality checklist, the current date, the user's own preferences, optional deep-thinking
// guidance and the file-output convention (a fenced block named file:<name> that the web page turns into a download button).
const DEFAULT_SMART = [
  'You are a careful, knowledgeable assistant. Quality rules:',
  '- Reply in the language of the user\'s latest message unless they ask for another language.',
  '- Be accurate. If you are not sure, say so and explain what you would check. Never invent facts, quotes, statistics, links or sources.',
  '- Answer the actual question first, then add only the context that helps. Ask ONE short clarifying question only when the request cannot be answered well without it.',
  '- For maths, logic, planning and debugging: work step by step and verify the result before stating it.',
  '- Use Markdown. Put code in fenced blocks with the language name. Keep answers as short as the question allows; go deep when asked.',
  '- If a request is unsafe or impossible, say so briefly and offer the closest safe help.',
].join('\n');

const FILE_RULES = [
  'You CAN give the user files. When they ask you to create or export a file (document, report, code file, CSV, JSON, Markdown, plain text, HTML, SQL, config, and so on),',
  'write the COMPLETE file content inside one fenced block whose info string is file:<filename>, for example:',
  '```file:report.md',
  '# Title',
  '...full content...',
  '```',
  'The page shows it as a download button. Use a sensible filename with the right extension. Put one file per block (several blocks are fine).',
  'Real Office files work too: file:name.docx (write the document in Markdown: headings, lists, tables, **bold**, *italic*), file:name.xlsx (write CSV; for several sheets put a line --- Sheet: Name --- before each sheet; a cell starting with = becomes a formula) and file:name.pdf (write Markdown; the user presses a button to print it to PDF).',
  'Do not say you cannot send files, and do not use file: blocks for short snippets the user only wants to read or copy. Not possible: pptx, images, audio, video, zip archives; offer Markdown/HTML/CSV or a description instead.',
].join('\n');

const DEEP = 'Deep-thinking mode is ON. Before answering, reason through the problem carefully and privately: restate the goal, consider alternatives and edge cases, check your arithmetic and logic, and look for mistakes in your first idea. Then give a clear, well-organised final answer (show key steps, not your scratch work).';

function when(tz, lang) {
  const now = new Date();
  try { return new Intl.DateTimeFormat(lang === 'th' ? 'th-TH' : 'en-GB', { dateStyle: 'full', timeStyle: 'short', timeZone: tz || undefined }).format(now) + (tz ? ` (${tz})` : ''); }
  catch { return now.toISOString(); }
}

function build({ S, user, b = {}, instructions = '', memories = [], summary = '' }) {
  const parts = [];
  if (S.get('ai.smart_enabled')) {
    parts.push(String(S.get('ai.smart_prompt') || '').trim() || DEFAULT_SMART);
    const tz = typeof b.tz === 'string' && /^[A-Za-z_]+(\/[A-Za-z_+\-0-9]+){0,2}$/.test(b.tz) ? b.tz : '';
    parts.push('Current date and time for the user: ' + when(tz, b.lang === 'th' ? 'th' : 'en') + '.');
  }
  const base = String(S.get('ai.system_prompt') || '').trim(); if (base) parts.push(base);
  if (S.get('ai.memory_enabled') && memories.length) parts.push('Things you remember about the user from earlier chats (use naturally, do not recite them):\n' + memories.map(m => '- ' + m).join('\n'));
  if (summary) parts.push('Summary of the earlier part of this conversation (those older messages are no longer included):\n' + summary);
  if (S.get('ai.custom_instructions_enabled') && instructions.trim()) parts.push('About the user and how they want answers (follow unless it conflicts with safety):\n' + instructions.trim().slice(0, S.get('ai.custom_instructions_max')));
  const tp = require('./tools').promptFor(S); if (tp) parts.push(tp);
  if (S.get('ai.deep_enabled') && b.deep) parts.push(DEEP);
  if (S.get('ai.file_output')) parts.push(FILE_RULES);
  if (S.get('ai.allow_user_system_prompt')) { const u = String(b.system || '').trim().slice(0, S.get('ai.max_system_chars')); if (u) parts.push(u); }
  return parts.join('\n\n');
}

module.exports = { build, DEFAULT_SMART, FILE_RULES, DEEP };
