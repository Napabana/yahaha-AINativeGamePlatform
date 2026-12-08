import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../src/app.js';
import { migrate, openDatabase } from '../src/db.js';
import { iso } from '../src/http.js';
import { trace } from '../src/trace.js';
import { seedDemos } from '../scripts/product/seed-demos.mjs';

const origin = 'http://localhost:8080';
const admin = '/api/v1/admin';

async function fixture(t) {
  const db = openDatabase(':memory:');
  migrate(db);
  const objects = new Map();
  let beforeRead;
  const storage = {
    bucket: 'test-maintenance',
    async check() {},
    async putObject(key, type, bytes) {
      if (objects.has(key)) return false;
      objects.set(key, { type, bytes: Buffer.from(bytes) });
      return true;
    },
    async readObject(key, type, max) {
      await beforeRead?.(key);
      const row = objects.get(key);
      if (!row) return null;
      return row.type === type && row.bytes.length <= max ? { bytes: Buffer.from(row.bytes) } : { corrupt: true };
    },
  };
  const config = { manifestKey: randomBytes(32).toString('hex'), manifestKeyId: 'test' };
  const app = createApp({ ...config, db, storage, appOrigin: origin, runtimeOrigin: 'http://127.0.0.1:8081',
    checkDatabase() {}, closeDependencies: () => db.close() });
  t.after(() => app.close());
  const call = (url, { method = 'GET', cookie, payload, key, sameOrigin = true, headers = {} } = {}) => app.inject({
    method, url, payload, headers: { host: 'localhost:8080', ...(sameOrigin && { origin }), ...(cookie && { cookie }),
      ...(key && { 'idempotency-key': key }), ...headers },
  });
  async function user(displayName) {
    const response = await call('/api/v1/auth/register', {
      method: 'POST', payload: { displayName, email: `${displayName}@example.test`, password: randomUUID() },
    });
    assert.equal(response.statusCode, 201, response.body);
    return { id: response.json().user.id, cookie: response.headers['set-cookie'].split(';')[0] };
  }
  const operator = await user('operator');
  const creator = await user('creator');
  db.prepare('INSERT INTO operators VALUES (?,?)').run(operator.id, iso());
  const get = (url, headers) => call(url, { cookie: operator.cookie, headers });
  const command = (url, payload, key = randomUUID()) => call(url, { method: 'POST', cookie: operator.cookie, payload, key });
  return { db, objects, operator, creator, call, get, command, seed: () => seedDemos(db, storage, config),
    interceptRead: (callback) => { beforeRead = callback; } };
}

test('operator access is server-enforced for console, records, streams and writes', async (t) => {
  const { db, operator, creator, call, get } = await fixture(t);
  const scope = `kind=task&id=${randomUUID()}`;
  for (const url of ['/admin', `${admin}/overview`, `${admin}/users`, `${admin}/games`, `${admin}/runtime`, `${admin}/tasks`,
    `${admin}/events?${scope}`, `${admin}/events/stream?${scope}`, `${admin}/audit`, `${admin}/moderation`]) {
    assert.equal((await call(url)).statusCode, 401, url);
    assert.equal((await call(url, { cookie: creator.cookie })).statusCode, 403, url);
    assert.equal((await get(url)).statusCode, 200, url);
  }
  const url = `${admin}/users/${creator.id}/policy`;
  const payload = { reason: 'Fixture quota', uploadBytes: 0, dailyTasks: 0, reviewRequired: true };
  assert.equal((await call(url, { method: 'POST', payload, cookie: creator.cookie, key: randomUUID() })).statusCode, 403);
  assert.equal((await call(url, { method: 'POST', payload, cookie: operator.cookie, key: randomUUID(), sameOrigin: false })).statusCode, 403);
  db.prepare('DELETE FROM operators WHERE user_id=?').run(operator.id);
  assert.equal((await get(`${admin}/overview`)).statusCode, 403);
});

test('takedown and restore keep the pointer, suppress public reads and audit only effective writes', async (t) => {
  const { db, operator, call, get, command, seed } = await fixture(t);
  const [{ gameId, versionId }] = await seed();
  const game = `/api/v1/games/${gameId}`;
  const paths = [game, `${game}/play`, `${game}/provenance`, `/play/${gameId}`, `${game}/versions/${versionId}/bundle/assets/cover.png`];
  for (const url of paths) assert.equal((await call(url)).statusCode, 200, url);
  const decision = { reason: 'Temporarily remove public access' };
  const key = randomUUID();
  const url = `${admin}/games/${gameId}/takedown`;
  const first = await command(url, decision, key);
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual((await command(url, decision, key)).json(), first.json());
  assert.equal((await command(url, { reason: 'Changed reason' }, key)).statusCode, 409);
  assert.equal((await call('/api/v1/games')).json().items.some(({ id }) => id === gameId), false);
  for (const path of paths) assert.equal((await call(path)).statusCode, 404, path);
  const session = await call(`${game}/play-session`, { method: 'POST', payload: { sessionId: randomUUID(), retryOf: null } });
  assert.equal(session.statusCode, 404);
  const restored = await command(`${admin}/games/${gameId}/restore`, { reason: 'Restore reviewed game' });
  assert.equal(restored.statusCode, 200, restored.body);
  for (const path of paths) assert.equal((await call(path)).statusCode, 200, path);
  assert.equal(db.prepare('SELECT current_version_id FROM games WHERE id=?').get(gameId).current_version_id, versionId);
  const { items } = (await get(`${admin}/audit?target=${gameId}`)).json();
  assert.deepEqual(items.map(({ action, actor_id }) => [action, actor_id]), [['restore', operator.id], ['takedown', operator.id]]);
  assert.throws(() => db.prepare('UPDATE admin_audit SET reason=? WHERE target_id=?').run('edited', gameId), /append-only/);
  assert.throws(() => db.prepare('DELETE FROM admin_audit WHERE target_id=?').run(gameId), /append-only/);
});

test('a bundle read already in flight withholds bytes after takedown', { timeout: 10_000 }, async (t) => {
  const { call, command, seed, interceptRead } = await fixture(t);
  const [{ gameId, versionId }] = await seed();
  const entered = Promise.withResolvers();
  const releaseRead = Promise.withResolvers();
  interceptRead(async (key) => {
    if (key === `bundles/${gameId}/${versionId}/scene.json`) {
      entered.resolve();
      await releaseRead.promise;
    }
  });
  const response = call(`/api/v1/games/${gameId}/versions/${versionId}/bundle/scene.json`).then((result) => {
    entered.reject(new Error(`Response completed before the storage read (${result.statusCode}).`));
    return result;
  });
  try {
    await entered.promise;
    const hidden = await command(`${admin}/games/${gameId}/takedown`, { reason: 'Hide during pending read' });
    assert.equal(hidden.statusCode, 200, hidden.body);
  } finally { releaseRead.resolve(); }
  const withheld = await response;
  assert.equal(withheld.statusCode, 404, withheld.body);
  assert.equal(withheld.json().error.code, 'NOT_FOUND');
});

test('observed corruption quarantines the version and requires a reviewed, verified repair', async (t) => {
  const { db, objects, call, get, command, seed } = await fixture(t);
  const [{ gameId, versionId }] = await seed();
  const object = objects.get(`bundles/${gameId}/${versionId}/scene.json`);
  const original = Buffer.from(object.bytes);
  object.bytes[0] ^= 1;
  const publicPath = `/api/v1/games/${gameId}/versions/${versionId}/bundle/scene.json`;
  const root = `${admin}/games/${gameId}/versions/${versionId}`;
  assert.equal((await call(publicPath)).json().error.code, 'ARTIFACT_INTEGRITY');
  assert.equal((await call(publicPath)).statusCode, 404);
  assert.equal((await call(`/api/v1/games/${gameId}/play`)).statusCode, 404);
  assert.equal((await get(`${root}/objects`)).json().quarantined, true);
  assert.equal((await get(`${root}/preview`)).statusCode, 200);
  assert.equal((await call(`${root}/bundle/manifest.json`)).statusCode, 401);
  assert.equal((await get(`${root}/bundle/manifest.json`)).statusCode, 200);
  assert.equal((await command(`${root}/release`, { reason: 'Attempt before repair' })).statusCode, 502);
  object.bytes = original;
  assert.equal((await command(`${root}/release`, { reason: 'Case still pending' })).statusCode, 409);
  const pending = db.prepare("SELECT id FROM moderation_cases WHERE version_id=? AND kind='integrity'").get(versionId);
  assert.ok(pending);
  const resolved = await command(`${admin}/moderation/${pending.id}/resolve`, { reason: 'Verified repaired bytes', decision: 'approved' });
  assert.equal(resolved.statusCode, 200, resolved.body);
  const release = await command(`${root}/release`, { reason: 'Release verified version' });
  assert.equal(release.statusCode, 200, release.body);
  assert.equal((await call(publicPath)).statusCode, 200);
  assert.equal(db.prepare('SELECT current_version_id FROM games WHERE id=?').get(gameId).current_version_id, versionId);
});

test('trace scope and Last-Event-ID prevent cross-scope reads and replay duplicates', async (t) => {
  const { db, creator, get } = await fixture(t);
  const task = randomUUID();
  db.prepare(`INSERT INTO generation_tasks(id,owner_id,prompt,status,created_at,updated_at,v2_run)
    VALUES (?,?,?,'failed',?,?,1)`).run(task, creator.id, 'Fixture generation', iso(), iso());
  const first = trace(db, { phase: 'worker', role: 'worker', status: 'failed', taskId: task });
  const second = trace(db, { phase: 'bundle_read', role: 'object-storage', status: 'failed', taskId: task,
    details: { path: 'scene.json', storageKey: 'private/not-exported', prompt: 'private-fixture' } });
  const query = `kind=task&id=${task}`;
  const events = (await get(`${admin}/events?${query}`)).json();
  assert.deepEqual(events.events.map(({ id }) => id), [first, second]);
  assert.deepEqual(events.events[1].details, { path: 'scene.json' });
  assert.equal((await get(`${admin}/events/${second}?kind=task&id=${randomUUID()}`)).statusCode, 404);
  const stream = await get(`${admin}/events/stream?${query}`, { 'last-event-id': String(first) });
  assert.match(stream.headers['content-type'], /^text\/event-stream/);
  assert.match(stream.body, new RegExp(`id: ${second}\\n`));
  assert.doesNotMatch(stream.body, new RegExp(`id: ${first}\\n|private-fixture|storageKey`));
});
