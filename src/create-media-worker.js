import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { frameLimit, frameRecord, videoLimit, videoSocket } from './create-media.js';

const exec = promisify(execFile);
const inputOptions = ['-protocol_whitelist', 'file', '-enable_drefs', '0', '-use_absolute_path', '0',
  '-max_alloc', '33554432', '-f', 'mov'];

async function sample(bytes, signal) {
  if (bytes.subarray(4, 8).toString('ascii') !== 'ftyp') throw new Error('INVALID_VIDEO');
  const dir = await mkdtemp('/tmp/media-');
  const path = join(dir, 'source.mp4');
  const options = { cwd: dir, env: { LANG: 'C', PATH: '/usr/bin:/bin' }, encoding: 'buffer', maxBuffer: 256 * 1024,
    signal, killSignal: 'SIGKILL' };
  try {
    await writeFile(path, bytes, { mode: 0o600 });
    const probe = await exec('/usr/bin/ffprobe', ['-v', 'error', ...inputOptions, '-show_entries',
      'format=duration:stream=codec_name,width,height,avg_frame_rate', '-select_streams', 'V:0', '-of', 'json', path], options);
    const { format, streams } = JSON.parse(probe.stdout);
    const durationMs = Math.ceil(Number(format.duration) * 1000);
    const stream = streams[0];
    const [numerator, denominator] = String(stream?.avg_frame_rate).split('/').map(Number);
    const rate = numerator / denominator;
    if (!Number.isFinite(durationMs) || durationMs < 200 || durationMs > 10_000 || !['h264','hevc','mpeg4','av1','vp9'].includes(stream?.codec_name) ||
        !Number.isInteger(stream.width) || !Number.isInteger(stream.height) || Math.min(stream.width, stream.height) < 16 ||
        Math.max(stream.width, stream.height) > 1920 || stream.width * stream.height > 1920 * 1080 ||
        !Number.isFinite(rate) || rate <= 0 || rate > 60) throw new Error('INVALID_VIDEO');
    const frames = [];
    for (const ratio of [0, 0.35, 0.7]) {
      const target = (Math.round(durationMs * ratio) / 1000 - 0.000001).toFixed(6);
      await capture(target);
    }
    const record = Buffer.from(JSON.stringify({ version: 1, durationMs, frames }));
    frameRecord(record);
    return record;

    async function capture(target) {
      for (const [size, quality] of [[448, 5], [320, 9]]) {
        const filter = `select='gte(t,${target})',scale=${size}:${size}:force_original_aspect_ratio=decrease:force_divisible_by=2,showinfo`;
        const { stdout, stderr } = await exec('/usr/bin/ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'info', '-xerror',
          ...inputOptions, '-threads', '1', '-max_pixels', '3000000', '-i', path, '-map', '0:V:0', '-an', '-sn', '-dn',
          '-filter_threads', '1', '-vf', filter, '-frames:v', '1', '-threads', '1', '-c:v', 'mjpeg', '-q:v', String(quality),
          '-f', 'image2pipe', 'pipe:1'], options);
        if (!stdout.length && frames.length) return;
        const match = /\bpts_time:([\d.]+)(?=\s)/.exec(stderr.toString());
        if (!match || !stdout.length) throw new Error('INVALID_VIDEO');
        if (stdout.length > frameLimit) continue;
        const atMs = Math.round(Number(match[1]) * 1000);
        if (atMs > (frames.at(-1)?.atMs ?? -1)) frames.push({ atMs, jpeg: stdout.toString('base64') });
        return;
      }
      throw new Error('INVALID_VIDEO');
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
}

process.umask(0o077);
await rm(videoSocket, { force: true });
let active = false;
const server = createServer({ requestTimeout: 28_000, headersTimeout: 5000 }, async (req, res) => {
  const size = Number(req.headers['content-length']);
  if (req.method !== 'POST' || req.url !== '/frames' || !Number.isSafeInteger(size) || size < 1 || size > videoLimit) {
    res.writeHead(422, { Connection: 'close' }).end();
    return;
  }
  if (active) { res.writeHead(503, { Connection: 'close' }).end(); return; }
  active = true;
  const stopped = new AbortController();
  res.on('close', () => stopped.abort());
  const timeout = AbortSignal.timeout(25_000);
  const signal = AbortSignal.any([stopped.signal, timeout]);
  const closeInput = () => { if (!req.complete) req.destroy(); };
  signal.addEventListener('abort', closeInput, { once: true });
  try {
    const chunks = [];
    let received = 0;
    for await (const chunk of req) {
      received += chunk.length;
      if (received > size) throw new Error();
      chunks.push(chunk);
    }
    if (received !== size) throw new Error();
    const data = await sample(Buffer.concat(chunks), signal);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': data.length }).end(data);
  } catch (error) {
    if (!res.destroyed) res.writeHead(timeout.aborted || error.code === 'ENOENT' ? 503 : 422).end();
  } finally {
    signal.removeEventListener('abort', closeInput);
    active = false;
  }
});
server.maxConnections = 3;
server.listen(videoSocket, () => { void chmod(videoSocket, 0o600); });
