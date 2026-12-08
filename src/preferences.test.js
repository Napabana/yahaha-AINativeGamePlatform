import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

function startPreferences(values, language, prefersDark) {
  const change = {};
  const media = { matches: prefersDark, addEventListener: (_, listener) => { change.media = listener; } };
  const root = { lang: 'en', dataset: {} };
  const window = { addEventListener: (event, listener) => { change[event] = listener; } };
  const localStorage = { getItem: (key) => values.get(key), setItem: (key, value) => values.set(key, value) };
  runInNewContext(read('./web/preferences.js'), {
    document: { documentElement: root }, matchMedia: () => media, navigator: { language }, window, localStorage,
  });
  return { root, prefs: window.yahahaPreferences, media, change, localStorage };
}

test('first paint follows browser defaults and explicit choices survive navigation and system changes', () => {
  const store = new Map([['yahaha-theme', 'invalid']]);
  const { root, prefs, media, change, localStorage } = startPreferences(store, 'zh-Hant', true);
  assert.equal(root.lang, 'zh-CN');
  assert.equal(root.dataset.theme, 'dark');
  media.matches = false;
  change.media();
  assert.equal(root.dataset.theme, 'light');

  prefs.set('language', 'en');
  prefs.set('theme', 'dark');
  change.media();
  assert.equal(root.dataset.theme, 'dark');
  const next = startPreferences(store, 'zh-CN', false);
  assert.equal(next.root.lang, 'en');
  assert.equal(next.root.dataset.theme, 'dark');
  store.delete('yahaha-language');
  change.storage({ key: 'yahaha-language', storageArea: localStorage });
  assert.equal(root.lang, 'zh-CN');
  const other = startPreferences(new Map(), 'fr-FR', false);
  assert.equal(other.root.lang, 'en');
  assert.equal(other.root.dataset.theme, 'light');
});

test('the sandbox keeps progress, canvas colors and the outcome when its appearance changes', () => {
  const events = new Map();
  const node = (dataset = {}) => ({ textContent: '', dataset, addEventListener() {}, setAttribute(key, value) { this[key] = value; } });
  const parentOrigin = 'https://app.example.test';
  const window = {
    parent: {},
    addEventListener: (name, listener) => events.set(name, listener),
    removeEventListener: (name) => events.delete(name),
  };
  const hud = node();
  const exit = node();
  const controls = node();
  const root = { lang: 'en', dataset: {} };
  const direction = node({ move: 'ArrowRight' });
  const palette = { background: '#123456', wall: '#aaaaaa', player: '#ffffff', accent: '#ffbb44' };
  const fills = [];
  const canvas = { ...node(), getContext: () => ({ fillRect() { fills.push(this.fillStyle); } }) };
  const elements = new Map([['canvas', canvas], ['#hud', hud], ['#exit', exit], ['.controls', controls]]);
  let frame;
  const document = { documentElement: root, querySelector: (selector) => elements.get(selector), querySelectorAll: () => [direction] };
  const bootstrap = /const bootstrap = `([\s\S]*?)`;/u.exec(read('./runtime.js'))[1];
  runInNewContext(`${bootstrap}\n${read('./web/scene-contract.js').replace(/^export /gm, '')}\n${read('./web/game-runtime.js')}`, {
    document, window, parentOrigin, location: { hash: '#zh-CN/light' }, performance: { now: () => 0 },
    requestAnimationFrame: (next) => { frame = next; }, setInterval() {},
  });
  assert.equal(hud.textContent, '正在加载游戏…');
  assert.equal(root.dataset.theme, 'light');

  const scene = {
    dslVersion: 1, grid: { width: 8, height: 8, walls: [] }, palette,
    player: { x: 0, y: 0, speed: 6, health: 2 },
    entities: [1, 2].map((x) => ({ id: `star${x}`, type: 'collectible', x, y: 0 })),
    rules: { win: { kind: 'collect', target: 2 }, timeLimitSec: 10 },
  };
  const notifications = [];
  const port = { postMessage: (data) => notifications.push(data) };
  const sessionId = '12345678-1234-1234-1234-123456789abc';
  const handshake = { source: window.parent, origin: parentOrigin, ports: [port], data: { type: 'init', sessionId } };
  events.get('message')({ ...handshake, origin: 'https://other.example.test' });
  assert.equal(port.onmessage, undefined);
  events.get('message')(handshake);
  const send = (data) => port.onmessage({ data: { sessionId, ...data } });
  send({ type: 'load', scene, images: [], language: 'en', theme: 'dark' });
  assert.equal(hud.textContent, 'Collect 0/2 · 2 health · 10 s');
  assert.equal(root.dataset.theme, 'dark');

  events.get('keydown')({ key: 'ArrowRight', isTrusted: true, preventDefault() {} });
  frame(40);
  assert.equal(hud.textContent, 'Collect 1/2 · 2 health · 10 s');
  send({ type: 'preferences', language: 'zh-CN', theme: 'light', sessionId: 'different' });
  assert.equal(root.lang, 'en');
  send({ type: 'preferences', language: 'zh-CN', theme: 'light' });
  assert.equal(hud.textContent, '收集 1/2 · 生命值 2 · 10 秒');
  assert.equal(direction['aria-label'], '向右');
  assert.equal(exit.textContent, '退出游戏');
  fills.length = 0;
  for (let time = 80; time <= 400; time += 40) frame(time);
  assert.equal(fills[0], palette.background);
  assert.equal(hud.textContent, '你赢了。');
  send({ type: 'preferences', language: 'en', theme: 'dark' });
  assert.equal(hud.textContent, 'You won.');
  assert.deepEqual(notifications.map(({ type }) => type), ['ready', 'started', 'ended']);
});
