// Feedback / roadmap board. (Donations and payment destinations live in routes/payments.js.)
const C = require('../lib/community'), A = require('../lib/auth');
module.exports = app => {
  const { db, S, route, log } = app;
  // ---- feedback board ----
  const fbOn = c => S.get('flag.feedback') && S.get('feedback.enabled') ? true : (c.fail(403, 'disabled'), false);
  route('GET', '/api/feedback', { auth: false }, async c => {
    if (!fbOn(c)) return; const q = C.ftsQuery(c.query.q || ''), sort = c.query.sort === 'new' ? 'f.id DESC' : 'f.votes DESC, f.id DESC', lim = S.get('feedback.page_size'), off = Math.max(0, +c.query.offset || 0);
    const cond = ['1=1'], args = []; if (c.query.kind) { cond.push('f.kind=?'); args.push(c.query.kind); } if (c.query.status) { cond.push('f.status=?'); args.push(c.query.status); } if (c.query.area) { cond.push('f.area=?'); args.push(c.query.area); }
    const rows = q ? db.prepare(`SELECT f.id,f.kind,f.area,f.title,f.status,f.votes,f.created_at FROM feedback_fts JOIN feedback f ON f.id=feedback_fts.rowid WHERE feedback_fts MATCH ? AND ${cond.join(' AND ')} ORDER BY ${sort} LIMIT ? OFFSET ?`).all(q, ...args, lim, off)
      : db.prepare(`SELECT f.id,f.kind,f.area,f.title,f.status,f.votes,f.created_at FROM feedback f WHERE ${cond.join(' AND ')} ORDER BY ${sort} LIMIT ? OFFSET ?`).all(...args, lim, off);
    const mine = c.user ? new Set(db.prepare('SELECT feedback_id FROM feedback_votes WHERE user_id=?').all(c.user.id).map(r => r.feedback_id)) : new Set(); c.send(200, rows.map(r => ({ ...r, voted: mine.has(r.id) })));
  });
  route('GET', '/api/feedback/similar', { auth: false }, async c => c.send(200, S.get('feedback.dup_check') ? C.similar(db, c.query.title || '', S.get('feedback.dup_max_suggestions')) : []));
  route('GET', '/api/feedback/roadmap', { auth: false }, async c => {
    if (!S.get('flag.roadmap') || !S.get('feedback.public_roadmap')) return c.fail(403, 'disabled'); const out = {};
    for (const col of S.get('feedback.kanban_columns')) out[col] = db.prepare('SELECT id,kind,title,votes FROM feedback WHERE status=? ORDER BY votes DESC, id DESC LIMIT 100').all(col); c.send(200, out);
  });
  route('POST', '/api/feedback', { auth: 'user', rate: 'feedback_per_hour' }, async c => {
    if (!fbOn(c)) return; const b = await c.json(), title = String(b.title || '').trim(), body = String(b.body || '').trim();
    if (!S.get('feedback.kinds').includes(b.kind) || title.length < 4 || title.length > S.get('feedback.title_max') || body.length < 1 || body.length > S.get('feedback.body_max')) return c.fail(400, 'invalid kind/title/body');
    const area = (S.get('feedback.areas') || []).includes(b.area) ? b.area : '', r = db.prepare('INSERT INTO feedback(user_id,kind,area,title,body) VALUES(?,?,?,?,?)').run(c.user.id, b.kind, area, title, body); const id = Number(r.lastInsertRowid);
    db.prepare('INSERT OR IGNORE INTO feedback_votes(feedback_id,user_id) VALUES(?,?)').run(id, c.user.id); db.prepare('UPDATE feedback SET votes=1 WHERE id=?').run(id); c.send(201, { id });
  });
  route('GET', '/api/feedback/:id', { auth: false }, async c => {
    const f = db.prepare('SELECT id,kind,area,title,body,status,votes,created_at FROM feedback WHERE id=?').get(+c.params.id); if (!f) return c.fail(404, 'not found');
    const mod = c.user && A.can(c.user.role, 'editor'); const cm = db.prepare(`SELECT c.id,c.parent_id,c.body,c.hidden,c.created_at,u.name FROM feedback_comments c JOIN users u ON u.id=c.user_id WHERE c.feedback_id=? ${mod ? '' : 'AND c.hidden=0'} ORDER BY c.id`).all(f.id);
    c.send(200, { ...f, comments: cm }); // flat list with parent_id; client nests (threads)
  });
  route('POST', '/api/feedback/:id/vote', { auth: 'user', rate: 'vote_per_min' }, async c => { // one vote per user: PK(feedback_id,user_id)
    if (!S.get('feedback.voting_enabled')) return c.fail(403, 'voting disabled'); const id = +c.params.id; if (!db.prepare('SELECT 1 FROM feedback WHERE id=?').get(id)) return c.fail(404, 'not found');
    const r = db.prepare('INSERT OR IGNORE INTO feedback_votes(feedback_id,user_id) VALUES(?,?)').run(id, c.user.id); if (r.changes) db.prepare('UPDATE feedback SET votes=votes+1 WHERE id=?').run(id);
    c.send(200, { votes: db.prepare('SELECT votes FROM feedback WHERE id=?').get(id).votes, counted: !!r.changes });
  });
  route('DELETE', '/api/feedback/:id/vote', { auth: 'user', rate: 'vote_per_min' }, async c => { const id = +c.params.id, r = db.prepare('DELETE FROM feedback_votes WHERE feedback_id=? AND user_id=?').run(id, c.user.id); if (r.changes) db.prepare('UPDATE feedback SET votes=MAX(0,votes-1) WHERE id=?').run(id); c.send(200, { ok: true }); });
  route('POST', '/api/feedback/:id/comments', { auth: 'user', rate: 'comment_per_min' }, async c => {
    if (!S.get('feedback.comments_enabled')) return c.fail(403, 'comments disabled'); const b = await c.json(), body = String(b.body || '').trim(), id = +c.params.id;
    if (!body || body.length > S.get('feedback.comment_max') || !db.prepare('SELECT 1 FROM feedback WHERE id=?').get(id)) return c.fail(400, 'invalid comment');
    if (b.parent_id && !db.prepare('SELECT 1 FROM feedback_comments WHERE id=? AND feedback_id=?').get(+b.parent_id, id)) return c.fail(400, 'bad parent');
    const hidden = S.get('feedback.moderation_queue') && !A.can(c.user.role, 'editor') ? 1 : 0;
    const r = db.prepare('INSERT INTO feedback_comments(feedback_id,user_id,parent_id,body,hidden) VALUES(?,?,?,?,?)').run(id, c.user.id, b.parent_id ? +b.parent_id : null, body, hidden); c.send(201, { id: Number(r.lastInsertRowid), pending_moderation: !!hidden });
  });
  route('PATCH', '/api/feedback/comments/:id', { auth: 'editor' }, async c => { const b = await c.json(); db.prepare('UPDATE feedback_comments SET hidden=? WHERE id=?').run(b.hidden ? 1 : 0, +c.params.id); log(c.user, 'comment_moderate', c.params.id, c.ip); c.send(200, { ok: true }); });
  const FLOW = { new: ['planned', 'in_progress', 'declined', 'done'], planned: ['in_progress', 'done', 'declined', 'new'], in_progress: ['done', 'planned', 'declined'], done: ['in_progress'], declined: ['new', 'planned'] };
  route('PATCH', '/api/feedback/:id/status', { auth: 'editor' }, async c => {
    const b = await c.json(), f = db.prepare('SELECT status FROM feedback WHERE id=?').get(+c.params.id); if (!f) return c.fail(404, 'not found');
    if (!(FLOW[f.status] || []).includes(b.status)) return c.fail(422, `cannot move ${f.status} -> ${b.status}`);
    db.prepare('UPDATE feedback SET status=? WHERE id=?').run(b.status, +c.params.id); log(c.user, 'feedback_status', `${c.params.id} ${b.status}`, c.ip); c.send(200, { ok: true });
  });
};
