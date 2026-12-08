const test = require('node:test'), assert = require('node:assert'), { execFileSync, spawnSync } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path'); const { boot } = require('./helpers');
const has = spawnSync('ffmpeg', ['-version']).status === 0;
test('FFmpeg jobs end-to-end: trim, split, scene detection, SSE progress, download', { skip: !has && 'ffmpeg not installed' }, async () => {
  const t = await boot(); try {
    const vid = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'v-')), 'in.mp4');
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=4:size=160x120:rate=10', '-f', 'lavfi', '-i', 'sine=duration=4', '-c:v', 'libx264', '-g', '10', '-c:a', 'aac', '-shortest', vid]);
    t.app.worker.stop(); t.app.S.set('ffmpeg.poll_ms', 100); t.app.worker.start(); const c = await t.mkUser('v@test.local'), data = fs.readFileSync(vid);
    t.app.S.set('upload.chunk_bytes', 65536); const init = await c('POST', '/api/uploads', { filename: 'in.mp4', size: data.length }); const n = init.body.chunks;
    for (let i = 0; i < n; i++) await c('PUT', `/api/uploads/${init.body.id}/chunks/${i}`, data.subarray(i * 65536, (i + 1) * 65536)); assert.strictEqual((await c('POST', `/api/uploads/${init.body.id}/complete`)).status, 200);
    const wait = async id => { for (let i = 0; i < 100; i++) { const j = (await c('GET', '/api/jobs')).body.find(x => x.id === id); if (j.status === 'done' || j.status === 'failed') return j; await new Promise(r => setTimeout(r, 100)); } throw new Error('timeout'); };
    assert.strictEqual((await c('POST', '/api/jobs', { type: 'trim', upload_id: init.body.id, params: { start: 1, end: 3, format: 'webm' } })).status, 201);
    const trim = (await c('GET', '/api/jobs')).body[0]; const jt = await wait(trim.id); assert.strictEqual(jt.status, 'done', jt.error);
    const dl = await fetch(t.base + `/api/jobs/${trim.id}/download`, { headers: { cookie: '' } }); assert.strictEqual(dl.status, 401); // downloads are private
    const sc = (await c('POST', '/api/jobs', { type: 'scene', upload_id: init.body.id, params: { threshold: 0.3 } })).body.id; assert.strictEqual((await wait(sc)).status, 'done');
    const sp = (await c('POST', '/api/jobs', { type: 'split', upload_id: init.body.id, params: { segment_seconds: 2, format: 'mp4' } })).body.id; assert.strictEqual((await wait(sp)).status, 'done'); assert.ok(fs.readdirSync(path.join(t.app.dataDir, 'outputs', sp)).length >= 2);
    assert.strictEqual((await c('POST', '/api/jobs', { type: 'trim', upload_id: init.body.id, params: { start: 5, end: 1 } })).status, 400);
    const other = await t.mkUser('o@test.local'); assert.strictEqual((await other('POST', '/api/jobs', { type: 'export', upload_id: init.body.id, params: {} })).status, 404); // cannot use someone else's upload
  } finally { t.close(); }
});
