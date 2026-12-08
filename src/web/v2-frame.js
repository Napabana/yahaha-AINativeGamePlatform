// Trusted iframe bridge. The parent supplies verified bytes and plan-derived controls.
const canvas = document.querySelector('canvas');
const play = document.querySelector('#play');
const pause = document.querySelector('#pause');
const exit = document.querySelector('#exit');
const controls = document.querySelector('#controls');
const held = new Set();
const pressed = new Set();
const buttons = new Map();
let worker, workerPort, port, appearance, manual, started, paused, outcome, pending, next = 0;
let workerURL, inputArm, lastWorkerReply;
const labels = { en: ['Start','Replay','Pause','Resume','Exit','Game screen'], 'zh-CN': ['开始','重玩','暂停','继续','退出','游戏画面'] };
function repaint() {
  const words = labels[appearance.language];
  document.documentElement.lang = appearance.language;
  document.documentElement.dataset.theme = appearance.theme;
  play.textContent = words[started ? 1 : 0];
  pause.textContent = words[paused ? 3 : 2];
  pause.disabled = !started || outcome !== 'playing';
  exit.textContent = words[4];
  canvas.setAttribute('aria-label', words[5]);
  for (const [item, button] of buttons) button.textContent = appearance.language === 'en' ? item.en : item.zh;
}
function command(type, payload) {
  pending = ++next;
  workerPort.postMessage({ type, ...payload, request: pending });
}
const tickMs = 1000 / 30;
let clockStart, sentTicks = 0, timer;
function stopClock() {
  if (timer !== undefined) clearTimeout(timer);
  timer = clockStart = undefined;
  sentTicks = 0;
}
function canAdvance() {
  return worker && !manual && started && !paused && !pending && outcome === 'playing' && !document.hidden;
}
function schedule() {
  if (timer !== undefined || !canAdvance()) return;
  const now = performance.now();
  clockStart ??= now;
  const deadline = clockStart + (sentTicks + 1) * tickMs;
  timer = setTimeout(runTick, Math.max(0, Math.ceil(deadline - now)));
}
function runTick() {
  timer = undefined;
  if (!canAdvance()) return;
  const target = Math.floor((performance.now() - clockStart) / tickMs);
  // Preserve fractional time across display refreshes and worker replies. A late
  // worker can catch up a few simulation steps with one draw and one round trip.
  const ticks = Math.min(3, target - sentTicks);
  if (ticks < 1) { schedule(); return; }
  sentTicks += ticks;
  advance(ticks);
}
function advance(ticks) {
  command('advance', { ticks, held: [...held], pressed: [...pressed] });
  pressed.clear();
}
function press(key) {
  if (!held.has(key)) pressed.add(key);
  held.add(key);
}
function acknowledge(event, mode, key, edge) {
  if (!manual || !event.isTrusted || !inputArm || inputArm.mode !== mode || inputArm.key !== key || inputArm.edge !== edge) return;
  const { id } = inputArm;
  inputArm = undefined;
  port.postMessage({ type: 'input_ack', id, held: held.has(key), pressed: pressed.has(key) });
}
function clearInput() { held.clear(); pressed.clear(); }
function reset(seed) {
  started = true;
  paused = false;
  stopClock();
  clearInput();
  repaint();
  command('reset', { seed });
  canvas.focus();
}
function cleanup() {
  stopClock();
  worker?.terminate();
  worker = undefined;
  workerPort?.close();
  if (workerURL) URL.revokeObjectURL(workerURL);
  workerURL = undefined;
}
function fail(phase, source = 'bridge') { cleanup(); port.postMessage({ type: 'error', phase, source }); }
const decode = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer;
function load(data) {
  appearance = data.appearance;
  manual = data.manual === true;
  // Keep the focus outline outside the game pixels captured during replay.
  if (manual) canvas.setAttribute('data-manual-capture', '');
  for (const item of data.controls) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.key = item.key;
    button.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      button.setPointerCapture(event.pointerId);
      press(item.key);
      if (event.pointerType === 'touch') acknowledge(event, 'touch', item.key, 'down');
    });
    button.addEventListener('pointerup', (event) => {
      held.delete(item.key);
      if (event.pointerType === 'touch') acknowledge(event, 'touch', item.key, 'up');
    });
    for (const event of ['pointercancel','lostpointercapture']) button.addEventListener(event, () => held.delete(item.key));
    button.addEventListener('click', (event) => { if (!manual && event.detail === 0) pressed.add(item.key); });
    buttons.set(item, button);
    controls.append(button);
  }
  repaint();
  const inputKeys = new Set(data.controls.map(({ key }) => key));
  addEventListener('keydown', (event) => {
    if (!manual && event.code === 'Escape') { port.postMessage({ type: 'dismiss_expanded' }); return; }
    if (!inputKeys.has(event.code) || (!manual && event.target instanceof HTMLButtonElement)) return;
    event.preventDefault();
    if (!event.repeat) {
      press(event.code);
      acknowledge(event, 'keyboard', event.code, 'down');
    }
  });
  addEventListener('keyup', (event) => {
    if (!inputKeys.has(event.code)) return;
    held.delete(event.code);
    acknowledge(event, 'keyboard', event.code, 'up');
  });
  addEventListener('blur', clearInput);
  document.addEventListener?.('visibilitychange', () => {
    stopClock();
    clearInput();
    schedule();
  });
  let kickoff;
  play.onclick = () => {
    if (pending || !worker) return;
    reset(0);
    kickoff = pending;
  };
  pause.onclick = () => {
    if (!started || outcome !== 'playing') return;
    paused = !paused;
    clearInput();
    stopClock();
    repaint();
    if (!paused) { canvas.focus(); schedule(); }
  };
  exit.onclick = () => { cleanup(); port.postMessage({ type: 'exit' }); };
  const channel = new MessageChannel();
  workerPort = channel.port1;
  const presenter = manual ? canvas.getContext('bitmaprenderer', { alpha: false }) : null;
  const offscreen = manual ? new OffscreenCanvas(canvas.width, canvas.height) : canvas.transferControlToOffscreen();
  if (manual && !presenter) throw new Error();
  // A classic worker can start from a blob created by this opaque document.
  workerURL = URL.createObjectURL(new Blob([decode(data.entry)], { type: 'text/javascript' }));
  worker = new Worker(workerURL);
  worker.onerror = (event) => { event.preventDefault(); fail('load', 'worker'); };
  workerPort.onmessage = ({ data: message }) => {
    if (message.type === 'error') { fail(message.phase, 'worker'); return; }
    if (!['ready','state'].includes(message.type)) return;
    if (message.type === 'state' && message.request !== pending) return;
    lastWorkerReply = performance.now();
    const previous = outcome;
    outcome = message.outcome;
    if (manual) {
      try { presenter.transferFromImageBitmap(message.bitmap); }
      catch { fail('present'); return; }
      // The worker bitmap has the completed draw. Present it, then allow a paint
      // between animation callbacks before the controller captures the surface.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (!worker) return;
        pending = 0;
        const rect = canvas.getBoundingClientRect();
        const rectangles = Object.fromEntries([...buttons].map(([item, button]) => {
          const bounds = button.getBoundingClientRect();
          return [item.key, [bounds.x + bounds.width / 2, bounds.y + bounds.height / 2]];
        }));
        port.postMessage({ type: message.type, outcome, rectangles, canvas: [rect.x, rect.y, rect.width, rect.height] });
      }));
      return;
    }
    pending = 0;
    if (message.type === 'ready') {
      play.disabled = false;
      port.postMessage({ type: 'ready' });
    } else if (message.request === kickoff) {
      kickoff = undefined;
      pause.disabled = false;
      port.postMessage({ type: 'started' });
    } else if (outcome !== 'playing' && previous !== outcome) {
      stopClock();
      pause.disabled = true;
      port.postMessage({ type: 'ended', result: outcome });
    }
    if (desiredAppearance) syncAppearance();
    schedule();
  };
  const images = data.images.map(([id, b64]) => [id, decode(b64)]);
  const modules = data.modules.map(([name, b64]) => [name, `data:text/javascript;base64,${b64}`]);
  worker.postMessage({ canvas: offscreen, appearance, images, modules, seed: 0, manual }, [offscreen, channel.port2, ...images.map((item) => item[1])]);
}
let desiredAppearance;
function syncAppearance() {
  if (pending || !worker || !desiredAppearance) return;
  appearance = desiredAppearance;
  desiredAppearance = undefined;
  repaint();
  command('appearance', { appearance });
}
addEventListener('message', function initialize(event) {
  if (event.source !== parent || event.origin !== allowedParent || port || !event.ports[0]) return;
  port = event.ports[0];
  let loaded = false;
  port.onmessage = ({ data }) => {
    try {
      if (!loaded && data.type === 'load') { loaded = true; load(data); }
      else if (!manual && worker && data.type === 'focus_game') canvas.focus();
      else if (!manual && data.type === 'appearance' && labels[data.appearance?.language] && ['light','dark'].includes(data.appearance.theme)) {
        desiredAppearance = data.appearance;
        syncAppearance();
      } else if (manual && !pending && data.type === 'reset') reset(data.seed);
      else if (manual && !pending && data.type === 'advance' && Number.isSafeInteger(data.ticks) && data.ticks > 0 && data.ticks <= 3900) advance(data.ticks);
      else if (manual && !pending && !inputArm && data.type === 'arm_input' && Number.isSafeInteger(data.id) &&
          ['keyboard','touch'].includes(data.mode) && ['down','up'].includes(data.edge) && [...buttons.keys()].some(({ key }) => key === data.key)) {
        inputArm = data;
        port.postMessage({ type: 'input_armed', id: data.id });
      }
    } catch { fail('load'); }
  };
  port.postMessage({ type: 'connected' });
});
setInterval(() => {
  // A healthy worker can have an advance in flight at every sampling instant.
  if (port && worker && lastWorkerReply !== undefined && (!pending || performance.now() - lastWorkerReply < 1000)) {
    port.postMessage({ type: 'heartbeat' });
  }
}, 1000);
addEventListener('pagehide', cleanup);
