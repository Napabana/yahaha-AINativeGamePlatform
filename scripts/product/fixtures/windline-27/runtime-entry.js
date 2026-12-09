// Stored verbatim in every V2 bundle. Runs inside the game's dedicated browser worker.
const allowedStates = new Set(['playing', 'win', 'lose']);
self.addEventListener('message', async function initialize({ data, ports }) {
  const port = ports[0];
  if (!port) return;
  const send = port.postMessage.bind(port);
  const assets = Object.create(null);
  const modules = Object.create(null);
  try {
    for (const [id, bytes] of data.images) {
      assets[id] = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    }
    for (const [name, url] of data.modules) modules[name] = await import(url);
    const ctx = data.canvas.getContext('2d', { alpha: false });
    const game = modules['modules/main.js'].createGame({ assets: Object.freeze(assets), modules: Object.freeze(modules) });
    if (typeof game.reset !== 'function' || typeof game.update !== 'function' || typeof game.draw !== 'function') throw new Error();
    let outcome = 'playing';
    let appearance = data.appearance;
    const capture = data.manual ? new OffscreenCanvas(640, 360) : null;
    const captureContext = capture?.getContext('2d', { alpha: false });
    function complete(message) {
      if (!capture) { send(message); return; }
      // Copy into a separate buffer so presenting a frame never clears the game's
      // backing canvas, including games that draw incrementally.
      captureContext.drawImage(data.canvas, 0, 0);
      const bitmap = capture.transferToImageBitmap();
      send({ ...message, bitmap }, [bitmap]);
    }
    function draw() {
      ctx.save();
      try { game.draw(ctx, appearance); } finally { ctx.restore(); }
    }
    function reset(seed) {
      game.reset(seed);
      outcome = 'playing';
      draw();
    }
    reset(data.seed);
    port.onmessage = ({ data: command }) => {
      try {
        if (command.type === 'reset') reset(command.seed);
        if (command.type === 'appearance') { appearance = command.appearance; draw(); }
        if (command.type === 'advance') {
          for (let i = 0; i < command.ticks && outcome === 'playing'; i++) {
            const result = game.update(1 / 30, new Set(command.held), new Set(i === 0 ? command.pressed : []));
            if (!allowedStates.has(result)) throw new Error();
            outcome = result;
          }
          draw();
        }
        complete({ type: 'state', outcome, request: command.request });
      } catch { send({ type: 'error', phase: command.type }); }
    };
    complete({ type: 'ready', outcome });
  } catch { send({ type: 'error', phase: 'load' }); }
}, { once: true });
