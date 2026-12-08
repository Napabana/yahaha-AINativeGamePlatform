import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const parent = {};
const origin = 'http://localhost:8080';
const sessionId = randomUUID();
const loadScript = (file) => readFile(new URL(`../src/web/${file}`, import.meta.url), 'utf8');
function fixture() {
  const listeners = new Map(), sent = [];
  const listen = (name, fn) => listeners.set(name, fn);
  const port = { postMessage: (message) => sent.push(message.type), close() {} };
  const canvas = { getContext: () => ({ fillRect() {} }), transferControlToOffscreen: () => ({}),
    setAttribute() {}, focus() {} };
  const controls = { setAttribute() {}, append() {} };
  const play = {};
  const nextFrame = [];
  const globals = { document: { documentElement: { lang: 'en', dataset: {} },
    querySelector: (selector) => ({ canvas, '#play': play, '#controls': controls, '.controls': controls })[selector] ?? { addEventListener() {} },
    querySelectorAll: () => [] }, parent, allowedParent: origin, addEventListener: listen,
    requestAnimationFrame: (fn) => nextFrame.push(fn), cancelAnimationFrame() {},
    setInterval() {}, clearInterval() {}, setTimeout() {}, performance: { now: () => 100 } };
  return { globals, listen, listeners, sent, port, play, nextFrame };
}

test('legacy bridge paints readiness and starts simulation only after trusted movement', async () => {
  const f = fixture();
  const window = { parent, addEventListener: f.listen, removeEventListener() {} };
  runInNewContext(await loadScript('game-runtime.js'), { ...f.globals, window, parentOrigin: origin, uuid: /^[0-9a-f-]{36}$/,
    applyAppearance: () => false, validateScene: () => null, spriteReferences: () => [] });
  f.listeners.get('message')({ source: parent, origin, data: { type: 'init', sessionId }, ports: [f.port] });
  f.port.onmessage({ data: { type: 'load', sessionId, images: [], scene: { grid: { width: 8, height: 8, walls: [] },
    palette: {}, rules: { win: { kind: 'reachExit' } }, player: { x: 2, y: 2, health: 1 }, entities: [] } } });
  assert.deepEqual(f.sent, ['ready']);
  assert.equal(f.nextFrame.length, 0);
  const move = (isTrusted) => f.listeners.get('keydown')({ key: 'ArrowRight', isTrusted, preventDefault() {} });
  move(false);
  assert.deepEqual(f.sent, ['ready']);
  move(true);
  move(true);
  assert.deepEqual(f.sent, ['ready','started']);
  assert.equal(f.nextFrame.length, 1);
});

test('V2 bridge acknowledges player start after the worker confirms reset', async () => {
  const f = fixture();
  const commands = [];
  const workerPort = { postMessage: (message) => commands.push(message), close() {} };
  runInNewContext(await loadScript('v2-frame.js'), { ...f.globals, URL: { createObjectURL: () => 'blob:fixture' }, Blob, atob,
    MessageChannel: class { port1 = workerPort; port2 = {}; }, Worker: class { postMessage() {} } });
  f.listeners.get('message')({ source: parent, origin, ports: [f.port] });
  f.port.onmessage({ data: { type: 'load', controls: [], images: [], modules: [], entry: '', appearance: { language: 'en', theme: 'dark' } } });
  workerPort.onmessage({ data: { type: 'ready', outcome: 'playing' } });
  assert.deepEqual(f.sent, ['connected','ready']);
  f.play.onclick({ isTrusted: true });
  assert.deepEqual(f.sent, ['connected','ready']);
  const [{ type, request }] = commands;
  assert.equal(type, 'reset');
  workerPort.onmessage({ data: { type: 'state', request: request + 1, outcome: 'playing' } });
  assert.deepEqual(f.sent, ['connected','ready']);
  workerPort.onmessage({ data: { type: 'state', request, outcome: 'playing' } });
  assert.deepEqual(f.sent, ['connected','ready','started']);
});
test('v2 heartbeat reports recent worker progress during an in-flight command but stops for a stalled worker', async () => {
  const f = fixture();
  let now = 0, sample;
  const commands = [];
  const workerPort = { postMessage: message => commands.push(message) };
  runInNewContext(await loadScript('v2-frame.js'), {
    ...f.globals, performance: { now: () => now }, setInterval: fn => { sample = fn; },
    URL: { createObjectURL: () => 'blob:fixture' }, Blob, atob,
    MessageChannel: class { port1 = workerPort; port2 = {}; }, Worker: class { postMessage() {} },
  });
  f.listeners.get('message')({ source: parent, origin, ports: [f.port] });
  f.port.onmessage({ data: { type: 'load', controls: [], images: [], modules: [], entry: '', appearance: { language: 'en', theme: 'dark' } } });
  workerPort.onmessage({ data: { type: 'ready', outcome: 'playing' } });
  f.play.onclick();
  now = 50;
  sample();
  assert.equal(f.sent.at(-1), 'heartbeat');
  const count = f.sent.length;
  now = 6000;
  sample();
  assert.equal(f.sent.length, count);
  workerPort.onmessage({ data: { type: 'state', outcome: 'playing', request: commands[0].request } });
  sample();
  assert.equal(f.sent.length, count + 2);
});
