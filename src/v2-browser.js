import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { qaBudget, touchGestureGapMs } from './v2-queue.js';
import { v2Document } from './v2-document.js';

export class ReplayError extends Error {
  constructor(code, scenario = -1, instruction = -1, evidence = null) {
    super(code);
    Object.assign(this, { code, scenario, instruction, evidence });
  }
}

function connect(chrome) {
  const waiting = new Map();
  let next = 0, buffer = '', closed;
  function close(code = 'BROWSER_UNAVAILABLE') {
    closed ??= code;
    for (const { reject } of waiting.values()) reject(new ReplayError(closed));
    waiting.clear();
  }
  chrome.on('error', () => close());
  chrome.on('exit', () => close());
  chrome.stdio[3].on('error', () => close());
  chrome.stdio[4].on('error', () => close());
  chrome.stdio[4].on('end', () => close());
  chrome.stdio[4].setEncoding('utf8');
  chrome.stdio[4].on('data', (chunk) => {
    buffer += chunk;
    if (buffer.length > 8_000_000) { close('BROWSER_PROTOCOL'); return; }
    let boundary;
    while ((boundary = buffer.indexOf('\0')) >= 0) {
      const text = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 1);
      let message;
      try { message = JSON.parse(text); } catch { close('BROWSER_PROTOCOL'); return; }
      if (message.method === 'Inspector.targetCrashed' || message.method === 'Target.targetCrashed') { close('BROWSER_CRASH'); return; }
      const callback = waiting.get(message.id);
      if (!callback) continue;
      waiting.delete(message.id);
      if (message.error) callback.reject(new ReplayError('BROWSER_PROTOCOL'));
      else callback.resolve(message.result);
    }
  });
  return {
    dispose: () => close(),
    async call(method, params = {}, sessionId, signal) {
      signal.throwIfAborted();
      if (closed) throw new ReplayError(closed);
      const id = ++next;
      let aborted;
      try {
        return await new Promise((resolve, reject) => {
          aborted = () => reject(signal.reason);
          signal.addEventListener('abort', aborted, { once: true });
          waiting.set(id, { resolve, reject });
          chrome.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
        });
      } finally {
        waiting.delete(id);
        signal.removeEventListener('abort', aborted);
      }
    },
  };
}

const shell = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0}iframe{display:block;border:0;width:640px;height:620px}</style><script>
let frame, port, failure;
const waiters = new Map();
const received = new Map();
function exchange(type, message) {
  if (failure) return Promise.resolve(failure);
  if (received.has(type)) { const data = received.get(type); received.delete(type); return Promise.resolve(data); }
  return new Promise((resolve) => { waiters.set(type, resolve); if (message) port.postMessage(message); });
}
async function handshake(url) {
  frame = document.createElement('iframe');
  frame.sandbox = 'allow-scripts';
  const loading = new Promise((ok) => { frame.onload = ok; });
  frame.src = url;
  document.body.append(frame);
  await loading;
  const channel = new MessageChannel();
  port = channel.port1;
  port.onmessage = ({data}) => {
    if (data.type === 'error') {
      failure = data;
      for (const resolve of waiters.values()) resolve(data);
      waiters.clear();
      return;
    }
    const resolve = waiters.get(data.type);
    if (resolve) { waiters.delete(data.type); resolve(data); }
    else if (data.type === 'input_ack') received.set(data.type, data);
  };
  const connected = exchange('connected');
  frame.contentWindow.postMessage({}, '*', [channel.port2]);
  return connected;
}
async function frameState(type, message) {
  const state = await exchange(type, message);
  if (state.type !== type) return state;
  const bounds = frame.getBoundingClientRect();
  state.canvas[0] += bounds.x;
  state.canvas[1] += bounds.y;
  for (const point of Object.values(state.rectangles)) { point[0] += bounds.x; point[1] += bounds.y; }
  return state;
}
</script><body></body>`;
const keyName = (code) => code.startsWith('Key') ? code.at(-1).toLowerCase() : ({ Space: ' ', ShiftLeft: 'Shift' })[code] ?? code;
const hash = (b64) => createHash('sha256').update(Buffer.from(b64, 'base64')).digest('hex');

async function withOrigins(signal, action) {
  let ownerOrigin;
  const server = createServer((request, response) => {
    const port = server.address().port;
    const parent = request.headers.host === `localhost:${port}` && request.url === '/';
    const runtime = request.headers.host === `127.0.0.1:${port}` && request.url === '/v2/';
    const doc = runtime ? v2Document(ownerOrigin) : null;
    const allowed = request.method === 'GET' && (parent || runtime);
    response.writeHead(allowed ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', ...(doc && { 'Content-Security-Policy': doc.csp }) });
    response.end(allowed ? (parent ? shell : doc.html) : '');
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening', { signal });
    const { port } = server.address();
    ownerOrigin = `http://localhost:${port}`;
    return await action(ownerOrigin, `http://127.0.0.1:${port}/v2/`);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

async function withBrowser(action) {
  const profile = await mkdtemp(join(tmpdir(), 'yahaha-browser-'));
  let chrome, client;
  try {
    // Independent hard stop and process-group cleanup cover a wedged renderer.
    chrome = spawn('/usr/bin/timeout', ['--signal=KILL', `${qaBudget.process / 1000}s`, '/usr/bin/chromium', '--headless', '--disable-setuid-sandbox',
      '--disable-dev-shm-usage', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run',
      '--disable-extensions', '--no-default-browser-check', '--mute-audio', '--no-proxy-server',
      '--host-resolver-rules=MAP localhost 127.0.0.1', '--remote-debugging-pipe', `--user-data-dir=${profile}`, 'about:blank'], {
      cwd: profile, env: { PATH: '/usr/bin:/bin', HOME: profile, LANG: 'C.UTF-8' }, detached: true,
      stdio: ['ignore','ignore','ignore','pipe','pipe'],
    });
    client = connect(chrome);
    return await action(client);
  } finally {
    client?.dispose();
    if (chrome?.pid) {
      const exited = chrome.exitCode === null && chrome.signalCode === null
        ? once(chrome, 'exit', { signal: AbortSignal.timeout(1000) }).catch(() => {}) : null;
      try { process.kill(-chrome.pid, 'SIGKILL'); } catch { /* Already exited. */ }
      await exited;
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

export async function sandboxStatus(signal) {
  return withBrowser(async (client) => {
    const call = (method, params, sessionId) => client.call(method, params, sessionId, signal);
    const { targetId } = await call('Target.createTarget', { url: 'chrome://sandbox/' });
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    await call('Page.enable', {}, sessionId);
    const response = await call('Runtime.evaluate', { expression: `new Promise((resolve) => {
      function poll() {
        const rows = [...document.querySelectorAll('tr')].map((row) => [...row.cells].map((cell) => cell.innerText.trim()));
        if (rows.some(([label]) => label.includes('TSYNC'))) resolve(rows);
        else setTimeout(poll, 50);
      }
      poll();
    })`, awaitPromise: true, returnByValue: true }, sessionId);
    const rows = response.result?.value ?? [];
    const enabled = (pattern) => rows.some(([label, value]) => pattern.test(label) && value === 'Yes');
    return { pidNamespace: enabled(/^PID namespace/i), networkNamespace: enabled(/^Network namespace/i),
      seccomp: enabled(/^Seccomp-BPF sandbox$/i), tsync: enabled(/TSYNC/i), yama: enabled(/Yama/i) };
  });
}

const timeoutByStage = {
  launch: 'BROWSER_LAUNCH_TIMEOUT', handshake: 'BROWSER_HANDSHAKE_TIMEOUT', ready: 'BROWSER_READY_TIMEOUT',
  step: 'BROWSER_STEP_TIMEOUT', input_down: 'BROWSER_INPUT_TIMEOUT', input_up: 'BROWSER_INPUT_TIMEOUT', capture: 'BROWSER_CAPTURE_TIMEOUT',
};

export async function replayCases(job, parent) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(qaBudget.replay)]);
  let stage = 'launch', scenario = -1, instruction = -1, observed = null;
  const recentFrames = new Map();
  const failure = (code) => new ReplayError(code, scenario, instruction, { stage, observed, frames: [...recentFrames] });
  try {
    return await withOrigins(signal, (ownerOrigin, runtimeUrl) => withBrowser(async (client) => {
      let stageSignal, inputId = 0;
      let lastTouchCompletion = -Infinity;
      let checkKeyboardFocus = true;
      const nextStage = (name, ms) => { stage = name; stageSignal = AbortSignal.any([signal, AbortSignal.timeout(ms)]); };
      nextStage('launch', qaBudget.launch);
      const { targetId } = await client.call('Target.createTarget', { url: 'about:blank' }, undefined, stageSignal);
      const { sessionId } = await client.call('Target.attachToTarget', { targetId, flatten: true }, undefined, stageSignal);
      const call = (method, params) => client.call(method, params, sessionId, stageSignal);
      await call('Page.enable');
      await call('Inspector.enable');
      await call('Page.bringToFront');
      await call('Emulation.setDeviceMetricsOverride', { width: 640, height: 620, deviceScaleFactor: 1, mobile: true });
      await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      const navigation = await call('Page.navigate', { url: `${ownerOrigin}/` });
      if (navigation.errorText) throw failure('BROWSER_UNAVAILABLE');
      async function evaluate(expression, expect) {
        const answer = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        const value = answer.result?.value;
        if (value?.type === 'error') throw failure(value.source === 'worker' ? 'CANDIDATE_RUNTIME' :
          value.phase === 'present' ? 'VISUAL_CAPTURE' : 'BROWSER_PROTOCOL');
        if (answer.exceptionDetails || value?.type !== expect) throw failure('BROWSER_PROTOCOL');
        return value;
      }
      while (true) {
        const loaded = await call('Runtime.evaluate', { expression: `location.origin === ${JSON.stringify(ownerOrigin)} && document.readyState === 'complete' && typeof handshake === 'function'`, returnByValue: true });
        if (loaded.result?.value === true) break;
        await delay(25, undefined, { signal: stageSignal });
      }
      nextStage('handshake', qaBudget.handshake);
      await evaluate(`handshake(${JSON.stringify(runtimeUrl)})`, 'connected');
      nextStage('ready', qaBudget.ready);
      await evaluate(`frameState('ready', ${JSON.stringify({ ...job.payload, manual: true, type: 'load' })})`, 'ready');
      const exchange = (message) => evaluate(`frameState('state', ${JSON.stringify(message)})`, 'state');
      async function snapshot(state, label) {
        nextStage('capture', qaBudget.capture);
        const [x, y, width, height] = state.canvas ?? [];
        if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || width !== 640 || height !== 360) throw failure('VISUAL_CAPTURE');
        const { data } = await call('Page.captureScreenshot', { format: 'png', clip: { x, y, width, height, scale: 1 }, fromSurface: true });
        if (!data || data.length > 1_400_000) throw failure('VISUAL_CAPTURE');
        if (label) recentFrames.set(`evidence/${scenario}-${label}.png`, data);
        return data;
      }
      async function paceTouchDown(armedAt = -Infinity, pacingSignal = signal) {
        // Use one host-time gap for the arm and the previous gesture, including
        // the first armed touch and touches after a reset.
        const earliest = Math.max(armedAt, lastTouchCompletion) + touchGestureGapMs;
        for (let remaining; (remaining = earliest - performance.now()) > 0;) {
          await delay(Math.ceil(remaining), undefined, { signal: pacingSignal });
        }
        pacingSignal.throwIfAborted();
      }
      async function dispatchTouch(down, point) {
        await call('Input.dispatchTouchEvent', { type: down ? 'touchStart' : 'touchEnd', touchPoints: down ? [point] : [] });
        // Use the completed edge. The up edge also counts so even a long
        // press leaves the full gap before the next gesture starts.
        lastTouchCompletion = performance.now();
      }
      async function focusForKeyboard(state) {
        const readFocus = () => evaluate(`({ type: 'focus', focused: document.hasFocus() && document.activeElement === frame })`, 'focus');
        nextStage('input_down', qaBudget.input);
        if (!(await readFocus()).focused) {
          const [x, y, width, height] = state.canvas ?? [];
          if (x !== 0 || y !== 0 || width !== 640 || height !== 360) throw failure('VISUAL_CAPTURE');
          await paceTouchDown();
          nextStage('input_down', qaBudget.input);
          // The trusted canvas has no gameplay pointer handler. Its center
          // is clear of the virtual keys and of the runtime toolbar.
          await dispatchTouch(true, { x: x + width / 2, y: y + height / 2, id: 0 });
          await dispatchTouch(false);
          if (!(await readFocus()).focused) throw failure('BROWSER_INPUT_ACK');
        }
        checkKeyboardFocus = false;
      }
      async function input(action, state, down) {
        const edge = down ? 'down' : 'up';
        if (down && action.mode === 'keyboard' && checkKeyboardFocus) await focusForKeyboard(state);
        nextStage(`input_${edge}`, qaBudget.input);
        const id = ++inputId;
        const arm = { type: 'arm_input', id, edge, key: action.key, mode: action.mode };
        const armed = await evaluate(`exchange('input_armed', ${JSON.stringify(arm)})`, 'input_armed');
        if (armed.id !== id) throw failure('BROWSER_INPUT_ACK');
        if (action.mode === 'touch') {
          const [x, y] = state.rectangles?.[action.key] ?? [];
          if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x >= 640 || y < 0 || y >= 620) throw failure('BROWSER_INPUT_ACK');
          if (down) await paceTouchDown(performance.now(), stageSignal);
          await dispatchTouch(down, { x, y, id: 0 });
        } else {
          await call('Input.dispatchKeyEvent', { type: down ? 'rawKeyDown' : 'keyUp', code: action.key, key: keyName(action.key) });
        }
        const ack = await evaluate(`exchange('input_ack')`, 'input_ack');
        if (ack.id !== id || ack.held !== down || ack.pressed !== down) throw failure('BROWSER_INPUT_ACK');
        if (action.mode === 'touch') lastTouchCompletion = performance.now();
      }
      async function runStep(action, state, enabled = true) {
        const hasInput = enabled && action.mode !== 'wait';
        if (hasInput) await input(action, state, true);
        nextStage('step', qaBudget.step);
        const result = await exchange({ type: 'advance', ticks: action.ticks });
        if (hasInput) await input(action, result, false);
        return result;
      }
      const replay = [];
      const images = [];
      for (const sample of job.cases) {
        scenario++;
        instruction = -1;
        observed = null;
        recentFrames.clear();
        const reset = () => {
          checkKeyboardFocus = true;
          nextStage('step', qaBudget.step);
          return exchange({ type: 'reset', seed: sample.seed });
        };
        let state = await reset();
        const start = await snapshot(state, 'start');
        let progress = start;
        const frames = [];
        const effects = [];
        for (const action of sample.steps) {
          instruction++;
          state = await runStep(action, state);
          observed = state.outcome;
          const after = await snapshot(state, 'progress');
          frames.push(after);
          if (progress === start && after !== start) progress = after;
        }
        const end = frames.at(-1);
        recentFrames.set(`evidence/${scenario}-end.png`, end);
        if (state.outcome !== sample.expect) throw failure('WRONG_OUTCOME');
        // Recreate the same prefix for each single-input omission. The primary
        // trajectory is captured once and replayed once for the determinism check.
        for (const [index, action] of sample.steps.entries()) {
          if (action.mode === 'wait') continue;
          instruction = index;
          let control = await reset();
          for (const prefix of sample.steps.slice(0, index)) control = await runStep(prefix, control);
          control = await runStep(action, control, false);
          const without = await snapshot(control, 'idle');
          if (frames[index] === without) throw failure('INPUT_NO_EFFECT');
          effects.push([hash(frames[index]), hash(without)]);
        }
        if (progress === start) throw failure('NO_FRAME_PROGRESS');
        const finalOutcome = state.outcome;
        state = await reset();
        if (await snapshot(state) !== start) throw failure('REPLAY_NONDETERMINISTIC');
        for (const [index, action] of sample.steps.entries()) {
          instruction = index;
          state = await runStep(action, state);
          if ((await snapshot(state)) !== frames[index]) throw failure('REPLAY_NONDETERMINISTIC');
        }
        if (state.outcome !== finalOutcome) throw failure('REPLAY_NONDETERMINISTIC');
        let without = '';
        if (effects.length) {
          let control = await reset();
          for (const action of sample.steps) control = await runStep(action, control, false);
          const idle = await snapshot(control, 'idle');
          if (idle === end) throw failure('INPUT_NO_EFFECT');
          without = hash(idle);
          images.push([`evidence/${scenario}-idle.png`, idle]);
        }
        replay.push({ outcome: finalOutcome, start: hash(start), progress: hash(progress), end: hash(end), without, inputs: effects.length, effects });
        images.push([`evidence/${scenario}-start.png`, start], [`evidence/${scenario}-progress.png`, progress], [`evidence/${scenario}-end.png`, end]);
      }
      return { report: { digest: job.digest, replay }, images };
    }));
  } catch (error) {
    if (error instanceof ReplayError) throw failure(error.code);
    if (signal.aborted) throw failure('QA_TIMEOUT');
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw failure(timeoutByStage[stage] ?? 'QA_TIMEOUT');
    throw failure(stage === 'launch' ? 'BROWSER_UNAVAILABLE' : 'BROWSER_PROTOCOL');
  }
}
