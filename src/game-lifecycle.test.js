import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from './app.js';
import { bundles } from './bundles.js';
import { migrate, openDatabase } from './db.js';
import { iso } from './http.js';
import { trace } from './trace.js';

const origin = 'http://localhost:8080';
const api = '/api/v1';
const now = '2026-12-07T12:00:00.000Z';
const scene = { dslVersion: 1, grid: { width: 8, height: 8, walls: [] },
  player: { x: 0, y: 0, speed: 3, health: 2 }, entities: [{ id: 'star', x: 1, y: 0, type: 'collectible' }],
  rules: { win: { kind: 'collect', target: 1 } },
  palette: { background: '#191939', wall: '#bbbbbb', player: '#ffffff', accent: '#ffcc77' } };

function fixture(t) {
  const db = openDatabase(':memory:');
  migrate(db);
  const objects = new Map();
  const storage = { bucket: 'fixture', async check() {},
    async putObject(key, _mime, bytes) { objects.set(key, { bytes }); return true; },
    async readObject(key) { return objects.get(key) ?? null; },
    async deleteObject(key) { objects.delete(key); } };
  const options = { db, storage, manifestKey: '34'.repeat(32), manifestKeyId: 'fixture' };
  const app = createApp({ ...options, appOrigin: origin, runtimeOrigin: 'http://127.0.0.1:8081',
    closeDependencies: () => db.close() });
  t.after(() => app.close());
  const bundle = bundles(options);
  const get = (url, cookie, headers = {}) => app.inject({ url,
    headers: { host: 'localhost:8080', ...(cookie === undefined ? {} : { cookie }), ...headers } });
  const post = (url, payload, cookie, key = randomUUID()) => app.inject({ url, method: 'POST', payload,
    headers: { host: 'localhost:8080', origin, ...(cookie === undefined ? {} : { cookie }), 'idempotency-key': key } });
  async function account(name) {
    const email = `${name}@example.test`;
    const reply = await post(`${api}/auth/register`, { email, displayName: name, password: randomUUID() });
    const body = reply.json();
    assert.equal(reply.statusCode, 201, `Registration failed: ${body.error?.code ?? 'unexpected response'}`);
    assert.deepEqual(body.user, { id: body.user?.id, email, displayName: name });
    assert.ok(body.user.id, 'Registration must return a user ID');
    const header = reply.headers['set-cookie'];
    const session = Array.isArray(header) ? header[0] : header;
    assert.ok(/^yh_session=[A-Za-z0-9_-]{43};/.test(session), 'Registration must issue a session cookie');
    const cookie = session.split(';')[0];
    const me = await get(`${api}/auth/me`, cookie);
    assert.equal(me.statusCode, 200);
    assert.deepEqual(me.json().user, body.user);
    return { id: body.user.id, cookie };
  }
  async function addVersion({ owner, gameId, number, title }) {
    const versionId = randomUUID();
    const taskId = randomUUID();
    const prompt = `Private input for ${title}`;
    db.prepare("INSERT INTO generation_tasks(id,owner_id,prompt,status,created_at,updated_at,v2_run) VALUES (?,?,?,'succeeded',?,?,1)")
      .run(taskId, owner, prompt, now, now);
    const spec = { title, description: 'Collect the star.', tags: ['Arcade'] };
    if (number === 1) db.prepare("INSERT INTO games(id,owner_id,source_task_id,title,description,tags_json,status) VALUES (?,?,?,?,?,?,'draft')")
      .run(gameId, owner, taskId, title, spec.description, JSON.stringify(spec.tags));
    db.prepare("INSERT INTO game_versions VALUES (?,?,?,'draft',?)").run(versionId, gameId, number, now);
    db.prepare('INSERT INTO game_version_sources VALUES (?,?,?,?,?)').run(versionId, taskId, title, spec.description, JSON.stringify(spec.tags));
    const rows = await bundle.create({ scene, spec, assets: [], gameId, versionId, versionNo: number, signal: AbortSignal.timeout(5_000) });
    for (const row of rows) db.prepare('INSERT INTO bundle_artifacts VALUES (?,?,?,?,?,?,?)')
      .run(versionId, row.path, row.bucket, row.storage_key, row.size, row.mime_type, row.sha256);
    return { versionId, taskId, prompt, bundle: `${api}/games/${gameId}/versions/${versionId}/bundle/manifest.json` };
  }
  return { db, objects, account, get, post, addVersion };
}

test('versions keep task mappings and live bytes until CAS publish, archive and restore', async (t) => {
  const { db, account, get, post, addVersion } = fixture(t);
  const owner = await account('owner');
  const other = await account('visitor');
  const id = randomUUID();
  const game = `${api}/games/${id}`;
  const work = `${api}/owner/games/${id}`;
  const v1 = await addVersion({ owner: owner.id, gameId: id, number: 1, title: 'Mountain' });
  const v2 = await addVersion({ owner: owner.id, gameId: id, number: 2, title: 'Prairie' });
  db.prepare("INSERT INTO game_derivations VALUES (?,?,?,'edit',?)").run(v2.taskId, id, v1.versionId, 'Change the background only.');
  assert.equal((await get(work)).statusCode, 401);
  assert.equal((await get(work, other.cookie)).statusCode, 404);
  assert.equal((await get(`${work}/versions/${v2.versionId}/input`, other.cookie)).statusCode, 404);
  assert.equal((await get(`${work}/versions/${v2.versionId}/input`, owner.cookie)).json().prompt, v2.prompt);
  assert.equal((await get(`${api}/tasks/${v1.taskId}/history`, owner.cookie)).json().result.versionId, v1.versionId);
  assert.equal((await get(`${api}/tasks/${v2.taskId}/history`, owner.cookie)).json().result.versionId, v2.versionId);
  const publish = (versionId, expectedVersionId, revision) => post(`${game}/publish`, { versionId, expectedVersionId, revision }, owner.cookie);
  assert.equal((await publish(v1.versionId, null, 0)).statusCode, 200);
  assert.equal((await get(v2.bundle)).statusCode, 404);
  const liveBefore = await get(v1.bundle);
  assert.equal(liveBefore.statusCode, 200);
  assert.equal(liveBefore.headers['cache-control'], 'public, no-cache, must-revalidate');
  assert.equal((await publish(v2.versionId, null, 0)).statusCode, 409);
  assert.equal((await get(`${game}/play`)).json().versionId, v1.versionId);
  assert.equal((await publish(v2.versionId, v1.versionId, 1)).statusCode, 200);
  assert.equal((await get(v1.bundle)).statusCode, 404);
  assert.equal((await get(v2.bundle)).json().version, 2);
  assert.equal((await publish(v1.versionId, v2.versionId, 2)).statusCode, 200);
  assert.equal((await get(v1.bundle)).body, liveBefore.body);

  assert.equal((await post(`${work}/archive`, { confirm: false, revision: 3 }, owner.cookie)).statusCode, 400);
  assert.equal((await post(`${work}/archive`, { confirm: true, revision: 3 }, owner.cookie)).statusCode, 200);
  assert.deepEqual((await get(`${api}/games`)).json().items, []);
  for (const path of [`/play/${id}`, game, `${game}/play`, v1.bundle, v2.bundle, `${game}/provenance`]) {
    const hidden = await get(path, undefined, { 'if-none-match': '*' });
    assert.equal(hidden.statusCode, 404, path);
    assert.equal(hidden.headers['cache-control'], 'no-store');
  }
  const archived = (await get(work, owner.cookie)).json();
  assert.equal(archived.status, 'archived');
  assert.equal(archived.archivedVersionId, v1.versionId);
  assert.ok(archived.events.some(({ phase, actorId }) => phase === 'archive' && actorId === owner.id));
  const restore = { versionId: v2.versionId, revision: archived.revision };
  const key = randomUUID();
  assert.equal((await post(`${work}/restore`, restore, other.cookie, key)).statusCode, 404);
  const restored = await post(`${work}/restore`, restore, owner.cookie, key);
  assert.equal(restored.statusCode, 200);
  assert.deepEqual((await post(`${work}/restore`, restore, owner.cookie, key)).json(), restored.json());
  assert.equal((await get(`${game}/play`)).json().versionId, v2.versionId);
  assert.equal(db.prepare("SELECT count(*) AS n FROM trace_events WHERE game_id=? AND phase='restore'").get(id).n, 1);
  assert.equal((await get(`${game}/remix/source`)).statusCode, 404);
  assert.equal((await post(`${work}/remix-permission`, { allowed: true, revision: restored.json().revision }, owner.cookie)).statusCode, 200);
  assert.deepEqual((await get(`${game}/remix/source`)).json(), { gameId: id, versionId: v2.versionId, title: 'Prairie' });
});

test('wire diagnostics are allowlisted and an owner retry requires charge confirmation', async (t) => {
  const { db, account, get, post } = fixture(t);
  const owner = await account('creator');
  const other = await account('other');
  const id = randomUUID();
  const at = iso();
  db.prepare(`INSERT INTO generation_tasks(id,owner_id,prompt,status,attempt,v2_run,error_code,created_at,updated_at)
    VALUES (?,?,?,'failed',1,1,'MODEL_UNCERTAIN',?,?)`).run(id, owner.id, 'Private prompt', at, at);
  trace(db, { taskId: id, attempt: 1, phase: 'code_0', role: 'model', status: 'uncertain', code: 'MODEL_UNCERTAIN',
    details: { roleCode: 'ROLE_WIRE_JSON', metrics: { httpStatus: 200, wireFailure: { malformedJSON: 1, raw: 'private body' } } } });
  const task = `${api}/tasks/${id}`;
  assert.equal((await get(`${task}/history`, other.cookie)).statusCode, 404);
  const history = await get(`${task}/history`, owner.cookie);
  assert.equal(history.statusCode, 200);
  assert.deepEqual(history.json().events[0].diagnostic, { roleCode: 'ROLE_WIRE_JSON', httpStatus: 200, malformedJSON: 1 });
  assert.doesNotMatch(history.body, /private body|Private prompt/);
  const unconfirmed = await post(`${task}/retry`, { attempt: 1, reason: 'SERVICE_RESTORED' }, owner.cookie);
  assert.equal(unconfirmed.statusCode, 409);
  assert.equal(unconfirmed.json().error.code, 'CONFIRM_MODEL_RETRY');
  const request = { attempt: 1, reason: 'RETRY_UNCERTAIN' };
  assert.equal((await post(`${task}/retry`, request, other.cookie)).statusCode, 404);
  const retry = await post(`${task}/retry`, request, owner.cookie);
  assert.equal(retry.statusCode, 202);
  assert.deepEqual((await post(`${task}/retry`, request, owner.cookie)).json(), retry.json());
});
