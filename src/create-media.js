import { request } from 'node:http';

export const rulesLimit = 64 * 1024;
export const videoLimit = 16 * 1024 * 1024;
export const frameLimit = 96 * 1024;
export const videoRecordLimit = 400 * 1024;
export const videoSocket = '/run/yahaha-media/media.sock';
export const isRules = (mime) => mime === 'text/plain' || mime === 'application/json';
export const referenceMime = (mime) => isRules(mime) || mime === 'video/mp4';
export const storedMime = (mime) => mime === 'video/mp4' ? 'application/json' : mime;
export const storedLimit = (mime) => mime === 'video/mp4' ? videoRecordLimit : rulesLimit;

export function readRules(bytes, mime) {
  if (!bytes.length || bytes.length > rulesLimit || !isRules(mime)) throw new Error('INVALID_RULES');
  try {
    const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!value.trim() || value.includes('\0')) throw new Error();
    if (mime === 'application/json') JSON.parse(value);
    return value;
  } catch { throw new Error('INVALID_RULES'); }
}

export function frameRecord(bytes) {
  if (!bytes.length || bytes.length > videoRecordLimit) throw new Error('INVALID_VIDEO');
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (value?.version !== 1 || !Number.isInteger(value.durationMs) || value.durationMs < 200 || value.durationMs > 10_000 ||
      !Array.isArray(value.frames) || value.frames.length < 1 || value.frames.length > 3) throw new Error('INVALID_VIDEO');
  let last = -1;
  const frames = value.frames.map(({ atMs, jpeg }) => {
    if (!Number.isInteger(atMs) || atMs <= last || atMs > value.durationMs || typeof jpeg !== 'string' ||
        jpeg.length > Math.ceil(frameLimit / 3) * 4) throw new Error('INVALID_VIDEO');
    const image = Buffer.from(jpeg, 'base64');
    if (!image.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ||
        !image.subarray(-2).equals(Buffer.from([255, 217])) || image.toString('base64') !== jpeg) throw new Error('INVALID_VIDEO');
    last = atMs;
    return { atMs, image };
  });
  return { durationMs: value.durationMs, frames };
}

export function extractVideo(bytes, socketPath = videoSocket) {
  return new Promise((resolve, reject) => {
    const unavailable = () => reject(new Error('MEDIA_UNAVAILABLE'));
    const req = request({ socketPath, path: '/frames', method: 'POST', signal: AbortSignal.timeout(30_000),
      headers: { 'Content-Length': bytes.length } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return res.statusCode === 422 ? reject(new Error('INVALID_VIDEO')) : unavailable();
      }
      let size = 0;
      const chunks = [];
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > videoRecordLimit) { res.destroy(); unavailable(); }
        else chunks.push(chunk);
      });
      res.on('error', unavailable);
      res.on('end', () => {
        try {
          const data = Buffer.concat(chunks);
          frameRecord(data);
          resolve(data);
        } catch { unavailable(); }
      });
    });
    req.on('error', unavailable);
    req.end(bytes);
  });
}
