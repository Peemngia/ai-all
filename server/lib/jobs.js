// Local FFmpeg job queue backed by SQLite. No shell is ever used: args are passed as an array.
const { spawn } = require('child_process'), fs = require('fs'), path = require('path');
function parseTime(v) {
  if (typeof v === 'number' && v >= 0) return v;
  const m = /^(?:(\d+):)?(?:(\d+):)?(\d+(?:\.\d+)?)$/.exec(String(v).trim());
  if (!m) throw new Error(`bad time: ${v}`);
  const parts = String(v).split(':').map(Number); return parts.reduce((a, x) => a * 60 + x, 0);
}
const escFilter = s => s.replace(/\\/g, '/').replace(/[:']/g, '\\$&').replace(/[,\[\];]/g, '\\$&');
function encodeArgs(fmt, S) {
  if (fmt === 'webm') return ['-c:v', 'libvpx-vp9', '-crf', String(S.get('ffmpeg.webm_crf')), '-b:v', '0', '-c:a', 'libopus'];
  if (fmt === 'mp4') return ['-c:v', 'libx264', '-preset', S.get('ffmpeg.preset'), '-crf', String(S.get('ffmpeg.mp4_crf')), '-c:a', 'aac', '-b:a', S.get('ffmpeg.audio_bitrate'), '-movflags', '+faststart'];
  throw new Error('format must be mp4 or webm');
}
// Returns { args, outputs:[...], span } ; pure function so it is unit-testable without ffmpeg.
function buildArgs(type, p, inPath, outDir, S, subPath) {
  const base = ['-y', '-hide_banner', '-nostdin', '-nostats', '-progress', 'pipe:1'];
  const th = S.get('ffmpeg.threads'); const thr = th > 0 ? ['-threads', String(th)] : [];
  const fmt = p.format || 'mp4', out = path.join(outDir, `out.${fmt}`);
  switch (type) {
    case 'trim': {
      const s = parseTime(p.start ?? 0), e = parseTime(p.end); if (e <= s) throw new Error('end must be after start');
      return { args: [...base, ...thr, '-ss', String(s), '-to', String(e), '-i', inPath, ...encodeArgs(fmt, S), out], outputs: [out], span: e - s };
    }
    case 'export': return { args: [...base, ...thr, '-i', inPath, ...encodeArgs(fmt, S), out], outputs: [out] };
    case 'split': {
      const seg = parseTime(p.segment_seconds); if (seg < 1) throw new Error('segment must be >= 1s');
      const pat = path.join(outDir, `part_%03d.${fmt}`);
      return { args: [...base, ...thr, '-i', inPath, '-c', 'copy', '-map', '0', '-f', 'segment', '-segment_time', String(seg), '-reset_timestamps', '1', pat], outputs: [outDir] };
    }
    case 'scene': {
      const t = Number(p.threshold ?? S.get('ffmpeg.scene_threshold')); if (!(t > 0 && t < 1)) throw new Error('threshold must be 0..1');
      return { args: ['-hide_banner', '-nostdin', '-i', inPath, '-vf', `select='gt(scene,${t})',showinfo`, '-an', '-f', 'null', '-'], outputs: [], parseScenes: true };
    }
    case 'subtitles': {
      if (!subPath) throw new Error('subtitle file required');
      const style = `FontName=${S.get('ffmpeg.subtitle_font')},FontSize=${S.get('ffmpeg.subtitle_size')},Outline=${S.get('ffmpeg.subtitle_outline')}`;
      return { args: [...base, ...thr, '-i', inPath, '-vf', `subtitles='${escFilter(subPath)}':force_style='${style.replace(/'/g, '')}'`, ...encodeArgs(fmt, S), out], outputs: [out] };
    }
    default: throw new Error('unknown job type');
  }
}
function parseScenes(stderr) { return [...stderr.matchAll(/pts_time:([0-9.]+)/g)].map(m => +m[1]); }
const run = (bin, args) => new Promise(res => { let o = ''; const c = spawn(bin, args); c.stdout.on('data', d => o += d); c.on('error', () => res('')); c.on('close', () => res(o)); });
class JobWorker {
  constructor(db, S, dataDir) { this.db = db; this.S = S; this.dir = dataDir; this.running = 0; this.timer = null; }
  start() { this.timer = setInterval(() => this.tick().catch(console.error), this.S.get('ffmpeg.poll_ms')); this.timer.unref(); }
  stop() { clearInterval(this.timer); }
  set(id, f) { const k = Object.keys(f); this.db.prepare(`UPDATE jobs SET ${k.map(x => x + '=?').join(',')}, updated_at=unixepoch() WHERE id=?`).run(...k.map(x => f[x]), id); }
  async tick() {
    if (!this.S.get('ffmpeg.enabled') || this.running >= this.S.get('ffmpeg.concurrency')) return;
    const j = this.db.prepare("SELECT * FROM jobs WHERE status='queued' ORDER BY created_at LIMIT 1").get(); if (!j) return;
    const claim = this.db.prepare("UPDATE jobs SET status='running', updated_at=unixepoch() WHERE id=? AND status='queued'").run(j.id);
    if (!claim.changes) return;
    this.running++; try { await this.exec(j); } catch (e) { this.set(j.id, { status: 'failed', error: String(e.message).slice(0, 500) }); } finally { this.running--; }
  }
  async exec(j) {
    const up = this.db.prepare('SELECT path FROM uploads WHERE id=? AND user_id=? AND status=?').get(j.input_upload, j.user_id, 'complete'); if (!up) throw new Error('input upload missing');
    const p = JSON.parse(j.params), outDir = path.join(this.dir, 'outputs', j.id); fs.mkdirSync(outDir, { recursive: true });
    let sub = null; if (p.subtitle_upload) { const s = this.db.prepare('SELECT path FROM uploads WHERE id=? AND user_id=? AND status=?').get(p.subtitle_upload, j.user_id, 'complete'); sub = s && s.path; }
    const plan = buildArgs(j.type, p, up.path, outDir, this.S, sub);
    let total = plan.span; if (!total) { const d = parseFloat(await run(this.S.get('ffmpeg.probe_bin'), ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', up.path])); total = d > 0 ? d : 0; }
    await new Promise((res, rej) => {
      const c = spawn(this.S.get('ffmpeg.bin'), plan.args); let err = ''; const to = setTimeout(() => c.kill('SIGKILL'), this.S.get('ffmpeg.job_timeout_min') * 60000);
      c.stdout.on('data', d => { const m = /out_time_(?:us|ms)=(\d+)/.exec(String(d)); if (m && total) this.set(j.id, { progress: Math.min(0.99, +m[1] / 1e6 / total) }); });
      c.stderr.on('data', d => { err = (err + d).slice(-2_000_000); });
      c.on('error', e => { clearTimeout(to); rej(new Error('ffmpeg not found: install FFmpeg or set ffmpeg.bin')); });
      c.on('close', code => { clearTimeout(to); if (plan.parseScenes) { fs.writeFileSync(path.join(outDir, 'scenes.json'), JSON.stringify(parseScenes(err))); return res(); } code === 0 ? res() : rej(new Error(err.split('\n').slice(-4).join(' '))); });
    });
    const out = plan.parseScenes ? path.join(outDir, 'scenes.json') : plan.outputs[0];
    this.set(j.id, { status: 'done', progress: 1, output: out });
  }
}
module.exports = { buildArgs, parseTime, parseScenes, JobWorker, escFilter };
