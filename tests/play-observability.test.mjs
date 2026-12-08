import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createApp } from '../src/app.js';
import { bundles } from '../src/bundles.js';
import { migrate, openDatabase } from '../src/db.js';
import { iso, sha256 } from '../src/http.js';
import { trace } from '../src/trace.js';
import { seedDemos } from '../scripts/product/seed-demos.mjs';

const origin = 'http://localhost:8080';

async function fixture(t) {
  const db = openDatabase(':memory:');
  migrate(db);
  const objects = new Map();
  const storage = { bucket: 'usage-test', async putObject(key, type, bytes) {
    objects.set(key, { type, bytes: Buffer.from(bytes) });
    return true;
  }, async readObject(key) { return objects.get(key) ?? null; } };
  const config = { manifestKey: '11'.repeat(32), manifestKeyId: 'test' };
  const app = createApp({ ...config, db, storage, appOrigin: origin, runtimeOrigin: 'http://127.0.0.1:8081',
    closeDependencies: () => db.close() });
  t.after(() => app.close());
  const call = (url, { payload, headers } = {}) => app.inject({ url, method: payload ? 'POST' : 'GET', payload,
    headers: { host: 'localhost:8080', origin, ...headers } });
  const [{ gameId, versionId }] = await seedDemos(db, storage, config);
  const owner = db.prepare('SELECT owner_id FROM games WHERE id=?').get(gameId).owner_id;
  const token = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(sha256(token), owner, iso(Date.now() + 600_000));
  const cookie = `yh_session=${token}`;
  const store = bundles({ ...config, db, storage });
  return { db, call, gameId, versionId, owner, cookie, store };
}

test('Play deduplicates and validates timed phases, and revalidates public bytes against the public pointer', async (t) => {
  const { db, call, gameId, versionId, owner, cookie, store } = await fixture(t);
  const game = `/api/v1/games/${gameId}`;
  const file = `${game}/versions/${versionId}/bundle/scene.json`;
  const sessionId = randomUUID();
  const session = (id) => call(`${game}/play-session`, { payload: { sessionId: id, retryOf: null } });
  const event = (phase, elapsedMs, value = null) => call(`${game}/play-events`, { payload: { sessionId, phase, value, elapsedMs } });
  assert.equal((await session(sessionId)).json().versionId, versionId);
  assert.equal((await session(sessionId)).json().versionId, versionId);
  assert.equal((await event('game_start', 2)).statusCode, 400);
  assert.equal((await event('load_start', 4)).statusCode, 204);
  const cold = await call(file, { headers: { 'x-play-session': sessionId } });
  assert.equal(cold.statusCode, 200, cold.body);
  assert.equal(cold.headers['cache-control'], 'public, no-cache, must-revalidate');
  assert.ok(cold.headers.etag);
  const conditional = { 'if-none-match': cold.headers.etag, 'x-play-session': sessionId };
  const warm = await call(file, { headers: conditional });
  assert.equal(warm.statusCode, 304, warm.body);
  assert.equal(warm.body, '');
  assert.equal((await event('load_success', 20)).statusCode, 204);
  assert.equal(db.prepare("SELECT count(*) AS count FROM trace_events WHERE session_id=? AND phase='game_start'").get(sessionId).count, 0);
  assert.equal((await event('load_failed', 21, 'LOAD_FAILED')).statusCode, 400);
  assert.equal((await event('game_start', 18)).statusCode, 400);
  const duplicate = await Promise.all([event('game_start', 25), event('game_start', 25)]);
  assert.deepEqual(duplicate.map((res) => res.statusCode), [204, 204]);
  assert.equal((await event('game_end', 30, 'win')).statusCode, 204);
  assert.equal((await event('game_exit', 35)).statusCode, 204);
  const events = db.prepare('SELECT phase,version_id,details FROM trace_events WHERE session_id=? ORDER BY id').all(sessionId);
  assert.deepEqual(events.map(({ phase }) => phase), ['page_view', 'load_start', 'bundle_read', 'bundle_read', 'load_success', 'game_start', 'game_end', 'game_exit']);
  assert.ok(events.every((row) => row.version_id === versionId));
  assert.equal(JSON.parse(events[3].details).cache, 'revalidated');
  assert.ok(Number.isInteger(JSON.parse(events[3].details).backendMs));
  assert.equal(JSON.parse(events[4].details).elapsedMs, 20);

  const preview = `/api/v1/owner/games/${gameId}/versions/${versionId}/bundle/scene.json`;
  assert.equal((await call(preview, { headers: conditional })).statusCode, 401);
  const privateRead = await call(preview, { headers: { ...conditional, cookie } });
  assert.equal(privateRead.statusCode, 200);
  assert.equal(privateRead.headers['cache-control'], 'no-store');
  assert.equal(privateRead.headers.etag, undefined);
  const privateTrace = db.prepare("SELECT * FROM trace_events WHERE phase='bundle_read' ORDER BY id DESC LIMIT 1").get();
  assert.equal(privateTrace.session_id, null);
  assert.equal(JSON.parse(privateTrace.details).cache, 'bypass');

  const next = randomUUID();
  const { value } = await store.manifest(gameId, versionId);
  const scene = JSON.parse(cold.body);
  delete scene.player.sprite;
  delete scene.backgroundSprite;
  for (const entity of scene.entities) delete entity.sprite;
  const rows = await store.create({ scene, spec: value, assets: [], gameId, versionId: next, versionNo: 2, signal: AbortSignal.timeout(10_000) });
  db.prepare("INSERT INTO game_versions VALUES (?,?,2,'published',?)").run(next, gameId, iso());
  const add = db.prepare('INSERT INTO bundle_artifacts VALUES (?,?,?,?,?,?,?)');
  for (const row of rows) add.run(next, row.path, row.bucket, row.storage_key, row.size, row.mime_type, row.sha256);
  db.prepare('INSERT INTO publish_records VALUES (?,?,?,?)').run(gameId, next, owner, iso());
  db.prepare('UPDATE games SET current_version_id=? WHERE id=?').run(next, gameId);
  const superseded = await call(file, { headers: conditional });
  assert.equal(superseded.statusCode, 404);
  assert.equal(superseded.headers['cache-control'], 'no-store');
  assert.equal(superseded.headers.etag, undefined);
  const fresh = (await session(randomUUID())).json();
  assert.equal(fresh.versionId, next);
  assert.equal(fresh.version, 2);
  const nextManifest = await call(fresh.manifestUrl);
  assert.equal(nextManifest.statusCode, 200);
  db.prepare('INSERT INTO admin_version_holds VALUES (?,?)').run(next, iso());
  const hidden = await call(fresh.manifestUrl, { headers: { 'if-none-match': nextManifest.headers.etag } });
  assert.equal(hidden.statusCode, 404);
  assert.equal(hidden.headers['cache-control'], 'no-store');
  assert.equal(hidden.headers.etag, undefined);

  const metrics = '/api/v1/admin/observability';
  assert.equal((await call(metrics)).statusCode, 401);
  assert.equal((await call(metrics, { headers: { cookie } })).statusCode, 403);
  db.prepare('INSERT INTO operators VALUES (?,?)').run(owner, iso());
  const report = (await call(`${metrics}?version=${versionId}`, { headers: { cookie } })).json();
  assert.deepEqual(report.timings.find(({ phase }) => phase === 'load_success'), { phase: 'load_success', samples: 1, meanMs: 16 });
  assert.equal(report.bundle.find(({ cache }) => cache === 'revalidated').timingSamples, 1);
  assert.equal(report.generation.tasks.samples, 0);
});

test('Operations prices matching model usage and keeps missing receipts and rates unknown', async (t) => {
  const key = 'ADMIN_MODEL_RATES';
  const original = process.env[key];
  process.env[key] = JSON.stringify({ fixture: { currency: 'USD', input: 4, output: 7, cacheRead: 1, cacheWrite: 0 } });
  t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
  const { db, call, owner, cookie } = await fixture(t);
  db.prepare('INSERT INTO operators VALUES (?,?)').run(owner, iso());
  const taskId = randomUUID();
  db.prepare(`INSERT INTO generation_tasks(id,owner_id,prompt,status,attempt,created_at,updated_at,finished_at)
    VALUES (?,?,?,'succeeded',1,?,?,?)`).run(taskId, owner, 'Private generation fixture', iso(), iso(), iso());
  for (const [phase, model, usageSamples] of [['code_0','fixture',1], ['code_1','unpriced',1], ['code_2','fixture',0]]) {
    trace(db, { taskId, attempt: 1, phase, role: 'model', status: 'succeeded', details: { model, elapsedMs: 10,
      metrics: { requests: 1, usageSamples, usage: { input: 100, output: 20, cacheRead: 25, cacheWrite: 0, totalTokens: 120 } } } });
  }
  const response = await call('/api/v1/admin/observability', { headers: { cookie } });
  assert.equal(response.statusCode, 200, response.body);
  const { generation } = response.json();
  assert.equal(generation.requests, 3);
  assert.equal(generation.tokens, 240);
  assert.equal(generation.tokenSamples, 2);
  assert.equal(generation.unpricedRoles, 2);
  assert.equal(generation.repairs, 2);
  assert.deepEqual(generation.tasks, { samples: 1, succeeded: 1 });
  assert.deepEqual(generation.estimates.map(({ currency, samples }) => [currency, samples]), [['USD', 1]]);
  assert.ok(Math.abs(generation.estimates[0].amount - 0.000465) < 1e-12);
  assert.doesNotMatch(response.body, /Private generation fixture/);
});

test('Play client waits for the explicit load action and for the bridge start acknowledgement', async () => {
  const path = new URL('../src/web/play-client.js', import.meta.url);
  const script = (await readFile(path, 'utf8')).replace(/^import .+;\r?\n/gm, '');
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { addEventListener(event, handler) { this[event] = handler; },
      toggleAttribute() {}, contains() { return false; }, querySelector() {} });
    return nodes.get(id);
  };
  const gameId = randomUUID(), versionId = randomUUID();
  const base = `/api/v1/games/${gameId}/versions/${versionId}/bundle/`;
  const requests = [], events = [];
  const browserWindow = new EventTarget();
  const history = [];
  browserWindow.addEventListener('yahaha:played', event => history.push(event.detail.id));
  let bridge;
  runInNewContext(script, { document: { getElementById: node, querySelector: node, body: node('body') },
    window: browserWindow, CustomEvent, location: { pathname: `/play/${gameId}` }, crypto: { randomUUID },
    AbortController, AbortSignal, performance, uuid: /^[0-9a-f-]{36}$/, preferences: { language: 'en' },
    t: (key) => key, text: (element, copy) => { element.textContent = typeof copy === 'function' ? copy() : copy; },
    async getJSON(url, options) {
      requests.push(url);
      if (url.endsWith('/play-session')) return { gameId, versionId, title: 'Fixture', version: 1, bundleBaseUrl: base };
      if (url.endsWith('/play-events')) events.push(JSON.parse(options.body).phase);
      return { runtimeOrigin: 'http://127.0.0.1:8081' };
    },
    openRuntime({ onState }) { bridge = onState; return () => {}; },
  });
  const drain = () => new Promise((resolve) => setImmediate(resolve));
  await drain();
  assert.deepEqual(requests, [`/api/v1/games/${gameId}/play-session`]);
  assert.equal(bridge, undefined);
  assert.equal(node('load-game').hidden, false);
  node('load-game').click();
  await drain();
  assert.deepEqual(events, ['load_start']);
  bridge('ready', undefined, { objective: 'Move' });
  await drain();
  assert.deepEqual(events, ['load_start', 'load_success']);
  bridge('started');
  await drain();
  assert.deepEqual(events, ['load_start', 'load_success', 'game_start']);
  assert.deepEqual(history, [gameId]);
});
