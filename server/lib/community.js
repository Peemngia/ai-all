// FTS5 helpers for duplicate detection / search (trigram tokenizer => works for Thai without a word segmenter).
function ftsQuery(text, max = 8) {
  const words = [...new Set((String(text).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []))].slice(0, max);
  return words.map(w => `"${w.replace(/"/g, '')}"`).join(' OR ');
}
function similar(db, title, limit = 5) {
  const q = ftsQuery(title); if (!q) return [];
  return db.prepare("SELECT f.id,f.title,f.status,f.votes FROM feedback_fts JOIN feedback f ON f.id=feedback_fts.rowid WHERE feedback_fts MATCH ? ORDER BY bm25(feedback_fts) LIMIT ?").all(q, limit);
}
module.exports = { ftsQuery, similar };
