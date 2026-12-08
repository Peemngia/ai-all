// Resumable chunked uploader. Enforces the size cap client-side too (the server is authoritative).
async function sha256Hex(buf) { if (!crypto.subtle) return null; const d = await crypto.subtle.digest('SHA-256', buf); return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join(''); }
async function uploadFile(file, { onProgress = () => {}, signal } = {}) {
  const max = CFG['upload.max_bytes'] || 2 ** 30; if (file.size > max) throw new Error(t('upload.toolarge', { max: fmtBytes(max) }));
  const rkey = `up:${file.name}:${file.size}:${file.lastModified}`; let id, info;
  const saved = CFG['upload.resume_enabled'] && localStorage.getItem(rkey);
  if (saved) { try { info = await api('GET', '/api/uploads/' + saved, null, { signal }); if (info.status === 'pending') id = saved; } catch { /* start fresh */ } }
  if (!id) { const r = await api('POST', '/api/uploads', { filename: file.name, size: file.size }, { signal }); id = r.id; info = { chunkSize: r.chunkSize, received: [] }; localStorage.setItem(rkey, id); }
  const cs = info.chunkSize, n = Math.ceil(file.size / cs), done = new Set(info.received); let bytes = [...done].reduce((a, i) => a + Math.min(cs, file.size - i * cs), 0);
  onProgress(bytes / file.size);
  const todo = [...Array(n).keys()].filter(i => !done.has(i)), par = Math.max(1, CFG['upload.parallel_chunks'] || 3), retries = CFG['upload.retry_max'] || 5;
  async function worker() {
    while (todo.length) {
      if (signal?.aborted) throw new DOMException('cancelled', 'AbortError'); const i = todo.shift(), blob = file.slice(i * cs, Math.min(file.size, (i + 1) * cs));
      for (let a = 0; ; a++) {
        try { const buf = await blob.arrayBuffer(), h = await sha256Hex(buf); await api('PUT', `/api/uploads/${id}/chunks/${i}`, new Uint8Array(buf), { signal, headers: h ? { 'x-chunk-sha256': h } : {} }); break; }
        catch (e) { if (e.name === 'AbortError' || (e.status && e.status < 500 && e.status !== 429 && e.status !== 422) || a >= retries) throw e; await new Promise(r => setTimeout(r, (CFG['upload.retry_backoff_ms'] || 800) * 2 ** a)); }
      }
      bytes += blob.size; onProgress(Math.min(1, bytes / file.size));
    }
  }
  await Promise.all(Array.from({ length: par }, worker));
  const res = await api('POST', `/api/uploads/${id}/complete`, null, { signal }); localStorage.removeItem(rkey); onProgress(1); return { id, ...res, name: file.name };
}
async function cancelUpload(file, id) { localStorage.removeItem(`up:${file.name}:${file.size}:${file.lastModified}`); if (id) try { await api('DELETE', '/api/uploads/' + id); } catch { /* ignore */ } }
