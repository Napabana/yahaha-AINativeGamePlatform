import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import { openDatabase, loadMigrations, migrate } from '../src/db.js';
import { iso, sha256 } from '../src/http.js';
import { createV2Worker } from '../src/v2-generation.js';

const origin = 'http://localhost:8080';
const api = '/api/v1';

async function fixture(t) {
  const db = openDatabase(':memory:');
  const migrations = loadMigrations();
  const recovery = migrations.findIndex(({ name }) => name === 'create-recovery.sql');
  assert.ok(recovery > 0);
  assert.equal(migrate(db, migrations.slice(0, recovery)), recovery);
  assert.equal(migrate(db, migrations), migrations.length - recovery);
  assert.equal(migrate(db), 0);
  const objects = new Map();
  const put = async (key, bytes) => { objects.set(key, Buffer.from(bytes)); return true; };
  const read = async (key) => objects.has(key) ? { bytes: objects.get(key) } : null;
  const storage = { async check() {}, bucket: 'test', putImage: put, readImage: read,
    putObject: (key, _mime, bytes) => put(key, bytes), readObject: read };
  const app = createApp({ db, storage, appOrigin: origin, runtimeOrigin: 'http://127.0.0.1:8081',
    manifestKey: '0'.repeat(64), manifestKeyId: 'test', checkDatabase() {}, startGenerationWorker: false,
    model: { name: 'gpt-6.2-sol', endpoint: 'http://127.0.0.1:1/v1/responses', getKey: () => 'fixture' },
    closeDependencies: () => db.close() });
  t.after(() => app.close());
  const call = (url, cookie, payload, headers = {}, method = payload === undefined ? 'GET' : 'POST') => app.inject({ url, method,
    payload, headers: { host: 'localhost:8080', origin, ...(cookie && { cookie }), ...headers } });
  async function register(name) {
    const res = await call(`${api}/auth/register`, null, { email: `${name}@example.test`, displayName: name, password: randomUUID() });
    assert.equal(res.statusCode, 201, res.body);
    return { id: res.json().user.id, cookie: res.headers['set-cookie'].split(';')[0] };
  }
  const create = (cookie, input, key = randomUUID()) => call(`${api}/tasks`, cookie, input, { 'idempotency-key': key });
  async function upload(cookie, filename, mimeType, bytes) {
    const reserved = await call(`${api}/uploads`, cookie, { filename, mimeType, size: bytes.length, sha256: sha256(bytes) },
      { 'idempotency-key': randomUUID() });
    assert.equal(reserved.statusCode, 201, reserved.body);
    const { artifactId, uploadUrl } = reserved.json();
    const uploaded = await call(uploadUrl, cookie, bytes, { 'content-type': mimeType, 'content-length': String(bytes.length) }, 'PUT');
    assert.equal(uploaded.statusCode, 204, uploaded.body);
    const completed = await call(`${api}/uploads/${artifactId}/complete`, cookie, undefined, {}, 'POST');
    assert.equal(completed.statusCode, 200, completed.body);
    return artifactId;
  }
  return { call, register, create, upload, db, objects };
}

test('private author input routes recover real uploads and edited tasks keep their source', async (t) => {
  const { call, register, create, upload, db, objects } = await fixture(t);
  const a = await register('author');
  const b = await register('reader');
  const prompt = 'Collect blue tokens.\nReturn when all are collected.';
  const rules = '<b>Collect every token.</b>\nOpen the gate.';
  const image = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'blue' } }).png().toBuffer();
  const imageId = await upload(a.cookie, 'token.png', 'image/png', image);
  const ruleId = await upload(a.cookie, 'scoring.txt', 'text/plain', Buffer.from(rules));
  const body = { prompt, assets: [{ artifactId: imageId, usage: 'Token sprite' }], references: [{ artifactId: ruleId, usage: 'Scoring' }] };
  const created = await create(a.cookie, body);
  assert.equal(created.statusCode, 202, created.body);
  const id = created.json().taskId;
  db.prepare("UPDATE generation_tasks SET status='failed',v2_run=1,attempt=1,error_code='PLAN_INVALID',finished_at=? WHERE id=?").run(iso(), id);
  const task = `${api}/tasks/${id}`;
  const page = `/create/tasks/${id}`;
  for (const path of [page, `${page}/edit`, `${page}/preview`]) {
    assert.equal((await call(path, a.cookie)).statusCode, 200);
    assert.equal((await call(path, b.cookie)).statusCode, 404);
    assert.equal((await call(path, null)).headers.location, '/auth');
  }
  assert.equal((await call(`${api}/admin/trace?kind=task&id=${id}`, b.cookie)).statusCode, 403);
  db.prepare('INSERT INTO operators VALUES (?,?)').run(b.id, iso());
  assert.equal((await call(`${api}/admin/trace?kind=task&id=${id}`, b.cookie)).json().task.id, id);
  const details = await call(`${task}/inputs`, a.cookie);
  assert.equal(details.headers['cache-control'], 'no-store');
  const inputs = details.json();
  assert.equal(inputs.prompt, prompt);
  assert.deepEqual(inputs.attachments.map(({ filename, mimeType, usage, size }) => [filename, mimeType, usage, size]),
    [['token.png', 'image/png', 'Token sprite', image.length], ['scoring.txt', 'text/plain', 'Scoring', Buffer.byteLength(rules)]]);
  for (const url of [`${task}/inputs`, ...inputs.attachments.map(({ previewUrl }) => previewUrl)]) {
    assert.equal((await call(url, b.cookie)).statusCode, 404);
    assert.equal((await call(url, null)).statusCode, 401);
  }
  const thumbnail = await call(`${task}/inputs/${imageId}`, a.cookie);
  assert.match(thumbnail.headers['content-type'], /^image\/png/);
  assert.equal(thumbnail.headers['cross-origin-resource-policy'], 'same-origin');
  const document = await call(`${task}/inputs/${ruleId}`, a.cookie);
  assert.match(document.headers['content-type'], /^application\/json/);
  assert.match(document.headers['content-security-policy'], /sandbox/);
  assert.equal(document.json().text, rules);
  assert.doesNotMatch((await call(`${api}/tasks`, a.cookie)).body, /blue tokens/);
  db.prepare('DELETE FROM create_input_filenames WHERE artifact_id=?').run(ruleId);
  const legacy = (await call(`${task}/inputs`, a.cookie)).json().attachments[1];
  assert.equal(legacy.filename, null);
  assert.equal(legacy.reusable, true);
  const edit = { ...body, prompt: `${prompt}\nAdd another gate.`, sourceTaskId: id };
  const key = randomUUID();
  assert.equal((await create(b.cookie, edit, key)).statusCode, 404);
  const revision = await create(a.cookie, edit, key);
  assert.equal(revision.statusCode, 202, revision.body);
  assert.deepEqual((await create(a.cookie, edit, key)).json(), revision.json());
  const child = (await call(`${task.slice(0, task.lastIndexOf('/'))}/${revision.json().taskId}/inputs`, a.cookie)).json();
  assert.equal(child.sourceTaskId, id);
  assert.equal(child.prompt, edit.prompt);
  assert.deepEqual(child.attachments.map(({ artifactId }) => artifactId), [imageId, ruleId]);
  assert.equal((await call(`${task}/inputs`, a.cookie)).json().prompt, prompt);
  objects.set(db.prepare('SELECT storage_key FROM create_references WHERE id=?').get(ruleId).storage_key, Buffer.from('changed'));
  assert.equal((await call(`${task}/inputs/${ruleId}`, a.cookie)).statusCode, 502);

  // Seed an already published fixture to exercise the public Play route without publishing.
  const childId = revision.json().taskId;
  const gameId = randomUUID();
  const versionId = randomUUID();
  const title = 'Fixture game';
  const now = iso();
  db.prepare("UPDATE generation_tasks SET status='succeeded',v2_run=1,attempt=1,finished_at=?,updated_at=? WHERE id=?").run(now, now, childId);
  db.prepare(`INSERT INTO games(id,owner_id,source_task_id,title,description,tags_json,status) VALUES (?,?,?,?,?,'[]','draft')`)
    .run(gameId, a.id, childId, title, title);
  db.prepare("INSERT INTO game_versions(id,game_id,version_no,status,created_at) VALUES (?,?,1,'published',?)").run(versionId, gameId, now);
  db.prepare("INSERT INTO game_version_sources VALUES (?,?,?,?,'[]')").run(versionId, childId, title, title);
  db.prepare("UPDATE games SET current_version_id=?,published_at=?,status='published' WHERE id=?").run(versionId, now, gameId);
  const play = await call(`${api}/games/${gameId}/play`, null);
  assert.equal(play.statusCode, 200, play.body);
  assert.doesNotMatch(play.body, /blue tokens|scoring\.txt|token\.png/);
  assert.equal((await call(`${play.json().bundleBaseUrl}inputs/${ruleId}`, null)).statusCode, 404);
  const preview = await call(`${api}/tasks/${childId}/preview`, a.cookie);
  assert.equal(preview.statusCode, 200, preview.body);
  assert.equal(preview.json().versionId, versionId);
  assert.equal((await call(`${api}/tasks/${childId}/preview`, b.cookie)).statusCode, 404);
});

test('real worker replans after rejected coverage without replaying a cached rejection or duplicating the retry', async (t) => {
  const { call, register, db } = await fixture(t);
  const a = await register('author');
  const b = await register('reader');
  const id = randomUUID();
  const prompt = 'Move right to the finish.';
  db.prepare(`INSERT INTO generation_tasks (id,owner_id,prompt,status,v2_run,created_at,updated_at)
    VALUES (?,?,?,'pending',0,?,?)`).run(id, a.id, prompt, iso(), iso());
  const calls = [];
  let approve = false;
  let replays = 0;
  const plan = { title: 'Finish', description: prompt, objective: prompt, tags: ['race'], assets: [],
    requirements: [{ quote: prompt, design: 'Move a square right.' }], controls: [{ key: 'ArrowRight', en: 'Right', zh: '右' }],
    cases: ['keyboard', 'touch'].map((mode) => ({ name: mode, checks: [0], seed: 0,
      steps: [{ mode, key: 'ArrowRight', ticks: 12 }], expect: 'win' })) };
  const worker = createV2Worker({ db, bundle: {}, async boundary() {}, async roleRunner({ role }) {
    calls.push(role);
    if (role.startsWith('planner')) return { result: plan };
    if (role.startsWith('coverage')) return { result: { status: approve ? 'covered' : 'missing', note: '' } };
    return { result: { modules: [{ path: 'modules/main.js', code: 'export function createGame() {}' }] } };
  }, async replay() { replays++; return { error: 'BROWSER_UNAVAILABLE' }; } });
  async function failed(attempt) {
    for (let i = 0; i < 250; i++) {
      const row = db.prepare('SELECT status,v2_run,error_code FROM generation_tasks WHERE id=?').get(id);
      if (row.status === 'failed' && row.v2_run === attempt) return row.error_code;
      await delay(30);
    }
    assert.fail('Worker did not reach expected terminal status');
  }
  try {
    assert.equal(await failed(1), 'PLAN_INVALID');
    const task = `${api}/tasks/${id}`;
    const rejected = (await call(task, a.cookie)).json();
    assert.equal(rejected.phase, 'coverage');
    assert.equal(rejected.canRetry, true);
    assert.equal(rejected.retryMayCharge, false);
    assert.deepEqual(rejected.evidence, []);
    const rejectedStages = ['planner_0', 'coverage_0', 'planner_1', 'coverage_1', 'planner_2', 'coverage_2'];
    assert.deepEqual(calls, rejectedStages);
    const input = { attempt: 1, reason: 'SERVICE_RESTORED' };
    assert.equal((await call(`${task}/retry`, b.cookie, input)).statusCode, 404);
    approve = true;
    const responses = await Promise.all([call(`${task}/retry`, a.cookie, input), call(`${task}/retry`, a.cookie, input)]);
    assert.deepEqual(responses.map(({ statusCode }) => statusCode), [202, 202]);
    assert.deepEqual(responses[0].json(), responses[1].json());
    assert.equal(await failed(2), 'BROWSER_UNAVAILABLE');
    const expectedCalls = [...rejectedStages, 'planner_0', 'coverage_0', 'code_0'];
    assert.deepEqual(calls, expectedCalls);
    assert.equal((await call(task, a.cookie)).json().manualRetries, 1);
    assert.equal((await call(`${task}/retry`, a.cookie, input)).json().eventId, responses[0].json().eventId);
    db.prepare('INSERT INTO operators VALUES (?,?)').run(b.id, iso());
    const admin = await call(`${api}/admin/trace?kind=task&id=${id}`, b.cookie);
    assert.deepEqual(admin.json().retiredCheckpoints.map(({ stage }) => stage), rejectedStages);
    const next = await call(`${task}/retry`, a.cookie, { ...input, attempt: 2 });
    assert.equal(next.statusCode, 202, next.body);
    assert.equal(await failed(3), 'BROWSER_UNAVAILABLE');
    assert.equal(replays, 2);
    assert.deepEqual(calls, expectedCalls, 'QA-only retry must use the approved plan and code');
    const exhausted = (await call(task, a.cookie)).json();
    assert.equal(exhausted.manualRetries, 2);
    assert.equal(exhausted.retryUnavailable, 'limit');
  } finally { await worker.close(); }
});
