import { createConnection } from 'node:net';

export const queuePath = '/run/yahaha-qa/browser.sock';
export const touchGestureGapMs = 650;
// Up to 10 cases of 10 steps. Each case runs 20 primary/determinism
// input slots and up to 45 omission-prefix input slots. A neutral focus tap
// takes at most one slot per reset, in place of pacing a keyboard step.
const maxPacingMs = 10 * (2 * 10 + 45) * touchGestureGapMs;
// Inside-out deadlines leave time to reap Chromium and return a sanitized reply.
// The same budgets apply on native Linux and under QEMU.
export const qaBudget = Object.freeze({ launch: 30_000, sandbox: 35_000, handshake: 20_000, ready: 35_000,
  input: 15_000, step: 20_000, capture: 15_000, replay: 150_000 + maxPacingMs, process: 156_000 + maxPacingMs,
  worker: 162_000 + maxPacingMs, queue: 170_000 + maxPacingMs });
export const queueTimeout = qaBudget.queue;
export const qaInfrastructureErrors = Object.freeze(['BROWSER_UNAVAILABLE','BROWSER_PROTOCOL','BROWSER_CRASH',
  'BROWSER_LAUNCH_TIMEOUT','BROWSER_HANDSHAKE_TIMEOUT','BROWSER_READY_TIMEOUT','BROWSER_INPUT_TIMEOUT','BROWSER_INPUT_ACK',
  'BROWSER_STEP_TIMEOUT','BROWSER_CAPTURE_TIMEOUT','QA_TIMEOUT','QA_MISSING','VISUAL_CAPTURE']);
export const requestLimit = 18 * 1024 * 1024;
export const replyLimit = 40 * 1024 * 1024;

// Explicit framing for a private, non-HTTP, single job queue.
export function receive(socket, limit, signal) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    function done(error, value) {
      socket.pause();
      socket.off('data', data);
      socket.off('end', closed);
      socket.off('close', closed);
      socket.off('error', done);
      signal.removeEventListener('abort', aborted);
      if (error) reject(error);
      else resolve(value);
    }
    const closed = () => done(new Error('QUEUE_UNAVAILABLE'));
    const aborted = () => done(new Error('QUEUE_TIMEOUT'));
    function data(chunk) {
      size += chunk.length;
      if (size > limit) return done(new Error('QUEUE_LIMIT'));
      const boundary = chunk.indexOf(10);
      if (boundary === -1) { chunks.push(chunk); return; }
      if (boundary !== chunk.length - 1) return done(new Error('QUEUE_PROTOCOL'));
      chunks.push(chunk.subarray(0, boundary));
      let value;
      try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return done(new Error('QUEUE_PROTOCOL')); }
      done(null, value);
    }
    if (signal.aborted) return aborted();
    signal.addEventListener('abort', aborted, { once: true });
    socket.once('close', closed);
    socket.once('end', closed);
    socket.once('error', done);
    socket.on('data', data);
    socket.resume();
  });
}

export async function requestReplay(job, parent, path = queuePath) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(queueTimeout)]);
  signal.throwIfAborted();
  const wire = JSON.stringify(job);
  if (Buffer.byteLength(wire) + 1 > requestLimit) throw new Error('QUEUE_LIMIT');
  const socket = createConnection({ path });
  socket.on('error', () => {});
  try {
    const reply = receive(socket, replyLimit, signal);
    socket.write(`${wire}\n`);
    return await reply;
  } finally { socket.destroy(); }
}
