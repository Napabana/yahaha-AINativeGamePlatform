const board = document.querySelector('canvas');
const ctx = board.getContext('2d');
const hud = document.querySelector('#hud');
const exit = document.querySelector('#exit');
const controls = document.querySelector('.controls');
const directionButtons = document.querySelectorAll('[data-move]');
const directions = { ArrowLeft: [-1,0], ArrowUp: [0,-1], ArrowDown: [0,1], ArrowRight: [1,0] };
const chrome = {
  en: {
    title: 'Game runtime', loading: 'Loading game…', board: 'Game board', controls: 'Game controls', exit: 'Exit game',
    ArrowLeft: 'Left', ArrowUp: 'Up', ArrowDown: 'Down', ArrowRight: 'Right',
    collect: (count, target) => `Collect ${count}/${target}`, reachExit: 'Reach the exit', survive: 'Survive',
    health: (count) => `${count} health`, time: (seconds) => `${seconds} s`, win: 'You won.', lose: 'Game over.',
  },
  'zh-CN': {
    title: '游戏运行界面', loading: '正在加载游戏…', board: '游戏画面', controls: '游戏操作', exit: '退出游戏',
    ArrowLeft: '向左', ArrowUp: '向上', ArrowDown: '向下', ArrowRight: '向右',
    collect: (count, target) => `收集 ${count}/${target}`, reachExit: '到达出口', survive: '存活',
    health: (count) => `生命值 ${count}`, time: (seconds) => `${seconds} 秒`, win: '你赢了。', lose: '游戏结束。',
  },
};
let copy = chrome[document.documentElement.lang];
let renderHud = () => { hud.textContent = copy.loading; };
function renderChrome() {
  copy = chrome[document.documentElement.lang];
  document.title = copy.title;
  board.setAttribute('aria-label', copy.board);
  controls.setAttribute('aria-label', copy.controls);
  exit.textContent = copy.exit;
  for (const button of directionButtons) button.setAttribute('aria-label', copy[button.dataset.move]);
  renderHud();
}
function updateAppearance({ language, theme }) {
  const oldLanguage = document.documentElement.lang;
  if (applyAppearance(language, theme) && oldLanguage !== language) renderChrome();
}
renderChrome();

const pressed = new Set();
let beginPlay;
function press(event, key) {
  if (!event.isTrusted || !beginPlay) return;
  pressed.add(key);
  beginPlay();
}
for (const button of directionButtons) {
  const key = button.dataset.move;
  button.addEventListener('pointerdown', (event) => {
    button.setPointerCapture(event.pointerId);
    press(event, key);
  });
  for (const event of ['pointerup','pointercancel','lostpointercapture']) button.addEventListener(event, () => pressed.delete(key));
  button.addEventListener('click', (event) => {
    if (event.detail === 0) {
      press(event, key);
      setTimeout(() => pressed.delete(key), 300);
    }
  });
}
window.addEventListener('keydown', (event) => {
  if (!Object.hasOwn(directions, event.key)) return;
  event.preventDefault();
  press(event, event.key);
});
window.addEventListener('keyup', (event) => pressed.delete(event.key));
window.addEventListener('blur', () => pressed.clear());

let port;
let sessionId;
let heartbeat;
let animation;
const sprites = new Map();
function notify(type, details = {}) { port?.postMessage({ type, sessionId, ...details }); }
function stop(type, details) {
  notify(type, details);
  beginPlay = undefined;
  clearInterval(heartbeat);
  cancelAnimationFrame(animation);
  for (const sprite of sprites.values()) sprite.close();
  sprites.clear();
  port?.close();
}
exit.addEventListener('click', () => stop('exit'));
window.addEventListener('pagehide', () => stop('exit'));

async function initialize({ scene, images }) {
  if (!Array.isArray(images) || images.length > 3 || images.some((image) => !image || typeof image.path !== 'string' ||
    !spritePattern.test(image.path) || !(image.bytes instanceof ArrayBuffer) || image.bytes.byteLength < 8 || image.bytes.byteLength > 4_194_304)) throw new Error();
  const paths = images.map(({ path }) => path);
  if (new Set(paths).size !== paths.length || validateScene(scene, paths) || spriteReferences(scene).length !== paths.length) throw new Error();
  for (const { path, bytes } of images) {
    const sprite = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    if (sprite.width > 1024 || sprite.height > 1024) { sprite.close(); throw new Error(); }
    sprites.set(path, sprite);
  }
  const { grid, palette, rules } = scene;
  const player = { ...scene.player };
  const entities = scene.entities.map((entity) => ({ ...entity, removed: false }));
  const key = (x, y) => y * grid.width + x;
  const walls = new Set(grid.walls.map(({ x, y }) => key(x,y)));
  const inside = (x,y) => x >= 0 && x < grid.width && y >= 0 && y < grid.height && !walls.has(key(x,y));
  const tileSize = 12;
  board.width = grid.width * tileSize;
  board.height = grid.height * tileSize;
  ctx.imageSmoothingEnabled = false;
  let elapsed = 0;
  let collected = 0;
  let nextMove = 0;
  let nextEnemy = 0;
  let nextHit = 0;
  let outcome;
  renderHud = () => {
    const goal = rules.win.kind === 'collect' ? copy.collect(collected, rules.win.target) : copy[rules.win.kind];
    const parts = [goal, copy.health(player.health)];
    if (rules.timeLimitSec) parts.push(copy.time(Math.max(0, Math.ceil(rules.timeLimitSec - elapsed))));
    const text = outcome ? copy[outcome] : parts.join(' · ');
    if (hud.textContent !== text) hud.textContent = text;
  };
  function draw() {
    ctx.fillStyle = palette.background;
    ctx.fillRect(0, 0, board.width, board.height);
    if (sprites.has(scene.backgroundSprite)) ctx.drawImage(sprites.get(scene.backgroundSprite), 0, 0, board.width, board.height);
    function tile(point, fill, inset = 1) {
      const x = point.x * tileSize;
      const y = point.y * tileSize;
      if (sprites.has(point.sprite)) ctx.drawImage(sprites.get(point.sprite), x, y, tileSize, tileSize);
      else { ctx.fillStyle = fill; ctx.fillRect(x+inset, y+inset, tileSize-2*inset, tileSize-2*inset); }
    }
    for (const wall of grid.walls) tile(wall, colorsForWall(), 0);
    for (const entity of entities) if (!entity.removed) tile(entity, entity.type === 'chaser' ? '#ff7897' : palette.accent, entity.type === 'collectible' ? 3 : 1);
    tile(player, palette.player, 2);
    renderHud();
  }
  function colorsForWall() { return palette.wall; }
  function tick(dt) {
    elapsed += dt;
    const direction = directions[[...pressed].at(-1)];
    if (direction && elapsed >= nextMove) {
      const x = player.x + direction[0], y = player.y + direction[1];
      if (inside(x,y)) { player.x = x; player.y = y; }
      nextMove = elapsed + 1 / player.speed;
    }
    const moveEnemies = elapsed >= nextEnemy;
    if (moveEnemies) nextEnemy = elapsed + 1 / (rules.enemySpeed ?? 2);
    for (const entity of entities) {
      if (entity.removed) continue;
      if (entity.type === 'chaser' && moveEnemies) {
        const dx = Math.sign(player.x - entity.x), dy = Math.sign(player.y - entity.y);
        if (dx && inside(entity.x + dx, entity.y)) entity.x += dx;
        else if (dy && inside(entity.x, entity.y + dy)) entity.y += dy;
      }
      if (entity.x !== player.x || entity.y !== player.y) continue;
      if (entity.type === 'collectible') { entity.removed = true; collected++; }
      if (entity.type === 'exit' && rules.win.kind === 'reachExit') outcome = 'win';
      if (entity.type === 'chaser' && elapsed >= nextHit) { player.health--; nextHit = elapsed + 1; }
    }
    if (rules.win.kind === 'collect' && collected >= rules.win.target) outcome = 'win';
    if (player.health <= 0) outcome = 'lose';
    if (!outcome && rules.timeLimitSec && elapsed >= rules.timeLimitSec) outcome = rules.win.kind === 'survive' ? 'win' : 'lose';
    if (outcome) notify('ended', { result: outcome });
  }
  let time, startTime;
  let budget = 0;
  function loop(now) {
    if (now - startTime >= 600_000) return stop('exit');
    budget = Math.min(budget + (now - time) / 1000, 4 / 30);
    time = now;
    for (let steps = 0; !outcome && budget >= 1 / 30 && steps < 4; steps++) { tick(1 / 30); budget -= 1 / 30; }
    draw();
    animation = requestAnimationFrame(loop);
  }
  draw();
  beginPlay = () => {
    if (startTime !== undefined) return;
    time = startTime = performance.now();
    animation = requestAnimationFrame(loop);
    notify('started');
  };
  notify('ready');
  heartbeat = setInterval(() => notify('heartbeat'), 1000);
}
function handshake(event) {
  const { data } = event;
  if (event.source !== window.parent || event.origin !== parentOrigin || event.ports.length !== 1 ||
      data?.type !== 'init' || typeof data.sessionId !== 'string' || !uuid.test(data.sessionId)) return;
  window.removeEventListener('message', handshake);
  sessionId = data.sessionId;
  port = event.ports[0];
  let loaded = false;
  port.onmessage = ({ data: message }) => {
    if (message?.sessionId !== sessionId) return;
    if (message.type === 'preferences' && loaded) updateAppearance(message);
    if (message.type === 'load' && !loaded) {
      loaded = true;
      updateAppearance(message);
      initialize(message).catch(() => stop('error', { code: 'RUNTIME_LOAD_FAILED' }));
    }
  };
}
window.addEventListener('message', handshake);
