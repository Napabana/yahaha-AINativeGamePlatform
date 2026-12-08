import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createApp } from '../src/app.js';
import { migrate, openDatabase } from '../src/db.js';
import { iso, sha256 } from '../src/http.js';
import { playerFields, publishedBundleInfo } from '../src/player-details.js';
import { seedDemos } from '../scripts/product/seed-demos.mjs';

const script = readFileSync(new URL('../src/web/v2-frame.js', import.meta.url), 'utf8');
function bridge() {
  const events = new Map();
  const timers = new Map();
  const commands = [];
  const signals = [];
  const nodes = new Map();
  const workerPort = { postMessage: (message) => commands.push(message), close() {} };
  const canvas = { focus() {}, setAttribute() {}, transferControlToOffscreen: () => ({}) };
  const parent = {}, document = { hidden: false, documentElement: { dataset: {} },
    querySelector(selector) {
      if (selector === 'canvas') return canvas;
      if (!nodes.has(selector)) nodes.set(selector, { append() {} });
      return nodes.get(selector);
    },
    createElement() { return { dataset: {}, addEventListener() {} }; },
    addEventListener: (name, handler) => events.set(name, handler) };
  let time = 0, id = 0;
  runInNewContext(script, { document, parent, allowedParent: 'http://localhost:8080',
    addEventListener: (name, handler) => events.set(name, handler), performance: { now: () => time },
    HTMLButtonElement: class {},
    setTimeout(fn, delay) { timers.set(++id, { fn, at: time + delay }); return id; },
    clearTimeout: (key) => timers.delete(key), setInterval() {},
    requestAnimationFrame() { assert.fail('interactive simulation must not poll display callbacks'); },
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} }, Blob, atob,
    MessageChannel: class { port1 = workerPort; port2 = {}; }, Worker: class { postMessage() {} terminate() {} },
  });
  const port = { postMessage: (message) => signals.push(message.type) };
  events.get('message')({ source: parent, origin: 'http://localhost:8080', ports: [port] });
  port.onmessage({ data: { type: 'load', controls: [{ key: 'Space', en: 'Jump', zh: '跳跃' }], images: [], modules: [], entry: '',
    appearance: { language: 'en', theme: 'dark' } } });
  workerPort.onmessage({ data: { type: 'ready', outcome: 'playing' } });
  function tick(now) {
    time = now;
    const timer = timers.entries().next().value;
    if (timer && now >= timer[1].at) { timers.delete(timer[0]); timer[1].fn(); }
  }
  function ack(outcome = 'playing') {
    workerPort.onmessage({ data: { type: 'state', request: commands.at(-1).request, outcome } });
  }
  return { nodes, timers, commands, signals, events, document, tick, ack };
}

test('interactive clock carries fractional debt at a fixed 30Hz through jitter', () => {
  const f = bridge();
  assert.equal(f.timers.size, 0);
  f.nodes.get('#play').onclick();
  assert.equal(f.timers.size, 0);
  f.ack();
  assert.deepEqual(f.signals, ['connected','ready','started']);
  let seen = f.commands.length;
  for (let ms = 7; ms <= 10_000; ms += 7) {
    f.tick(ms);
    if (seen !== f.commands.length) { seen = f.commands.length; f.ack(); }
  }
  f.tick(10_001);
  const advances = f.commands.slice(1);
  assert.ok(advances.every(({ ticks }) => ticks === 1));
  assert.equal(advances.length, 300);
});

test('worker backpressure, pause, hiding and terminal state leave no clock polling', () => {
  const f = bridge();
  f.nodes.get('#play').onclick();
  f.ack();
  f.tick(34);
  assert.equal(f.commands.at(-1).ticks, 1);
  assert.equal(f.timers.size, 0);
  f.tick(224);
  f.ack();
  f.tick(225);
  assert.equal(f.commands.at(-1).ticks, 3);
  f.nodes.get('#pause').onclick();
  f.ack();
  assert.equal(f.timers.size, 0);
  f.nodes.get('#pause').onclick();
  f.document.hidden = true;
  f.events.get('visibilitychange')();
  f.tick(10_000);
  assert.equal(f.timers.size, 0);
  f.document.hidden = false;
  f.events.get('visibilitychange')();
  f.tick(10_034);
  assert.equal(f.commands.at(-1).ticks, 1);
  f.ack('lose');
  assert.equal(f.signals.at(-1), 'ended');
  assert.equal(f.timers.size, 0);
});

test('a short key tap while the worker is busy survives to the next command exactly once', () => {
  const f = bridge();
  f.nodes.get('#play').onclick();
  f.ack();
  f.tick(34);
  f.events.get('keydown')({ code: 'Space', preventDefault() {} });
  f.events.get('keyup')({ code: 'Space' });
  f.ack();
  f.tick(67);
  assert.equal(f.commands.at(-1).held.length, 0);
  assert.deepEqual([...f.commands.at(-1).pressed], ['Space']);
  f.ack();
  f.tick(101);
  assert.equal(f.commands.at(-1).pressed.length, 0);
});

test('player fields are a bounded projection and outcomes must agree with QA', () => {
  const plan = { requirements: [{ quote: 'private brief' }], cases: [
    { name: 'Reach finish', expect: 'win', seed: 4 }, { name: 'Crash', expect: 'lose' }, { name: 'Untested', expect: 'lose' },
  ] };
  const fields = playerFields(plan, { objective: 'Ride to the finish', controls: [{ key: 'Space', en: 'Jump', zh: '跳跃', extra: 'private' }] },
    { replay: [{ outcome: 'win' }, { outcome: 'lose' }, { outcome: 'playing' }] });
  assert.deepEqual(fields, { gameplay: 'Ride to the finish', controls: [{ key: 'Space', en: 'Jump', zh: '跳跃' }],
    winScenarios: ['Reach finish'], lossScenarios: ['Crash'] });
  const manifest = { runtime: 'web-game-v2', files: [{ path: 'assets/cover.png', size: 124 }, { path: 'plan.json', size: 987 },
    { path: 'evidence/0-end.png', size: 543 }, { path: 'qa.json', size: 333 }, { path: 'controls.json', size: 82 }], signature: 'x'.repeat(43) };
  const publicManifest = { ...manifest, files: [manifest.files[0], manifest.files[4]] };
  assert.deepEqual(publishedBundleInfo(Buffer.from(JSON.stringify(manifest)), manifest), {
    bytes: 206 + Buffer.byteLength(JSON.stringify(publicManifest)), includesAssets: true,
  });
});

test('legacy bundle size matches the public payload and the account uses the existing operator guard', async (t) => {
  const db = openDatabase(':memory:');
  migrate(db);
  const objects = new Map();
  const storage = { bucket: 'test', async putObject(key, type, bytes) { objects.set(key, { type, bytes: Buffer.from(bytes) }); },
    async readObject(key) { return objects.get(key) ?? null; } };
  const config = { manifestKey: '12'.repeat(32), manifestKeyId: 'test' };
  const app = createApp({ ...config, db, storage, appOrigin: 'http://localhost:8080', runtimeOrigin: 'http://127.0.0.1:8081',
    startGenerationWorker: false, closeDependencies: () => db.close() });
  t.after(() => app.close());
  const [{ gameId, versionId }] = await seedDemos(db, storage, config);
  const owner = db.prepare('SELECT owner_id FROM games WHERE id=?').get(gameId).owner_id;
  const token = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(sha256(token), owner, iso(Date.now() + 600_000));
  const call = (url, signedIn = false) => app.inject({ url, headers: { host: 'localhost:8080', ...(signedIn && { cookie: `yh_session=${token}` }) } });
  const base = `/api/v1/games/${gameId}`;
  const manifest = await call(`${base}/versions/${versionId}/bundle/manifest.json`);
  const info = await call(`${base}/player-details`);
  assert.equal(info.statusCode, 200, info.body);
  assert.deepEqual(info.json(), { setting: null, gameplay: null, controls: [], winScenarios: [], lossScenarios: [],
    bundle: { bytes: manifest.rawPayload.length + manifest.json().files.reduce((total, file) => total + file.size, 0), includesAssets: true } });
  assert.deepEqual((await call(`${base}/player-actions`)).json(), { owner: false, canEdit: false, versionId, canRemix: false });
  assert.deepEqual((await call(`${base}/player-actions`, true)).json(), { owner: true, canEdit: false, versionId, canRemix: false });
  db.prepare('INSERT INTO game_lifecycle(game_id,remix_allowed) VALUES (?,1)').run(gameId);
  assert.equal((await call(`${base}/player-actions`)).json().canRemix, true);
  assert.equal((await call(`${base}/player-actions`, true)).json().canRemix, false);
  const adminAccess = '/api/v1/account/admin-access';
  assert.equal((await call(adminAccess)).statusCode, 401);
  assert.equal((await call(adminAccess, true)).statusCode, 403);
  assert.equal((await call('/admin', true)).statusCode, 403);
  db.prepare('INSERT INTO operators VALUES (?,?)').run(owner, iso());
  assert.equal((await call(adminAccess, true)).statusCode, 204);
  assert.equal((await call('/admin', true)).statusCode, 200);
  db.prepare('INSERT INTO admin_version_holds VALUES (?,?)').run(versionId, iso());
  assert.equal((await call(`${base}/player-details`)).statusCode, 404);
  assert.equal((await call(`${base}/player-actions`, true)).statusCode, 404);
});
