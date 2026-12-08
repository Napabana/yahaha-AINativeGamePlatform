import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createApp } from './app.js';
import { migrate, openDatabase } from './db.js';
import { iso, sha256 } from './http.js';
import { PiRoleError } from './pi-role-session.js';
import { stagingStorage } from './staging.js';
import { buildV2 } from './v2-artifact.js';
import { createV2Worker } from './v2-generation.js';

const origin = 'http://localhost:8080';
const brief = 'Move right to the finish.';
const plan = { title: 'Finish', description: brief, objective: brief, tags: ['race'], assets: [],
  requirements: [{ quote: brief, design: 'Move a square right.' }], controls: [{ key: 'ArrowRight', en: 'Right', zh: '右' }],
  cases: ['keyboard','touch'].map((mode) => ({ name: mode, checks: [0], seed: 0,
    steps: [{ mode, key: 'ArrowRight', ticks: 12 }], expect: 'win' })) };
function fixture(t) {
  const db = openDatabase(':memory:');
  migrate(db);
  t.after(() => db.close());
  return db;
}
function addTask(db, owner) {
  if (!owner) {
    owner = randomUUID();
    db.prepare('INSERT INTO users VALUES (?,?,?,?,?)').run(owner, 'owner@example.test', 'Owner', 'disabled', iso());
  }
  const task = randomUUID();
  db.prepare("INSERT INTO generation_tasks(id,owner_id,prompt,status,created_at,updated_at,v2_run) VALUES (?,?,?,'pending',?,?,0)")
    .run(task, owner, brief, iso(), iso());
  return task;
}
function taskApi(t, db) {
  const app = createApp({ db, appOrigin: origin, runtimeOrigin: 'http://127.0.0.1:8081', storage: {} });
  t.after(() => app.close());
  const request = (url, { cookie, payload } = {}) => app.inject({ url, method: payload ? 'POST' : 'GET',
    headers: { host: 'localhost:8080', origin, ...(cookie && { cookie }) }, payload });
  async function account(name) {
    const res = await request('/api/v1/auth/register', { payload: { email: `${name}@example.test`, password: randomUUID(), displayName: name } });
    assert.equal(res.statusCode, 201);
    return { cookie: res.headers['set-cookie'].split(';')[0], id: res.json().user.id };
  }
  return { request, account };
}
async function until(p) {
  for (let n = 0; n < 100; n++) { if (p()) return; await delay(30); }
  assert.fail('Timed out waiting for worker state');
}

const candidate = { modules: [{ path: 'modules/main.js', code: 'export function createGame() {}' },
  { path: 'modules/night.js', code: `export const stars = '${'星'.repeat(4700)}';` },
  { path: 'modules/day.js', code: `export const clouds = '${'云'.repeat(4700)}';` }] };
function roleResult(role) {
  return role.startsWith('planner') ? plan : role.startsWith('coverage') ? { status: 'covered', note: '' } : candidate;
}

test('real v2 worker resumes after Stop and rechecks a rejected QA package on owner retry', async (t) => {
  const db = fixture(t);
  const { request, account } = taskApi(t, db);
  const owner = await account('owner');
  const task = addTask(db, owner.id);
  const calls = [];
  const replays = [];
  const options = { db, bundle: {}, async replay(job) {
    replays.push(job);
    return { error: 'QA_REQUEST_INVALID', scenario: -1, instruction: -1, evidence: { stage: 'queue' } };
  }, async roleRunner({ role }) {
    calls.push(role);
    return { result: roleResult(role) };
  } };
  const snapshot = () => ({ ...db.prepare('SELECT status,v2_run,error_code FROM generation_tasks WHERE id=?').get(task) });
  const events = (phase) => db.prepare(`SELECT id,attempt,parent_id,status,code,input_sha,output_sha FROM trace_events
    WHERE task_id=? AND phase=? ORDER BY id`).all(task, phase).map((event) => ({ ...event }));
  const loadCode = () => db.prepare("SELECT * FROM generation_checkpoints WHERE task_id=? AND stage='code_0'").get(task);
  const loadPlan = () => db.prepare("SELECT * FROM generation_checkpoints WHERE task_id=? AND stage='plan'").get(task);
  async function runUntilFailed(attempt, code) {
    const worker = createV2Worker(options);
    try { await until(() => snapshot().status === 'failed'); } finally { await worker.close(); }
    assert.deepEqual(snapshot(), { status: 'failed', v2_run: attempt, error_code: code });
  }
  async function retry(attempt) {
    const res = await request(`/api/v1/tasks/${task}/retry`, { ...owner, payload: { attempt, reason: 'SERVICE_RESTORED' } });
    assert.equal(res.statusCode, 202, res.body);
    return res.json().eventId;
  }

  let reached = false;
  const first = createV2Worker({ ...options, async boundary(stage, _id, signal) {
    if (stage === 'plan') { reached = true; await delay(30_000, undefined, { signal }); }
  } });
  try { await until(() => reached); } finally { await first.close(); }
  assert.equal(snapshot().v2_run, 1);
  assert.deepEqual(calls, ['planner_0', 'coverage_0']);
  assert.equal(loadCode(), undefined);
  const savedPlan = loadPlan();
  assert.deepEqual(JSON.parse(savedPlan.payload).data, plan);

  await runUntilFailed(2, 'QA_REQUEST_INVALID');
  const history = await request(`/api/v1/tasks/${task}/history`, owner);
  assert.equal(history.statusCode, 200, history.body);
  assert.equal(history.json().canRetry, true);
  assert.deepEqual(calls, ['planner_0', 'coverage_0', 'code_0']);
  assert.ok(events('plan').some(({ attempt, status }) => attempt === 2 && status === 'resumed'));
  assert.deepEqual(events('service_retry'), []);
  const saved = loadCode();
  assert.ok(saved);
  assert.equal(saved.attempt, 2);
  assert.ok(Buffer.byteLength(saved.payload) > 24 * 1024);
  assert.deepEqual(JSON.parse(saved.payload).data, candidate);
  assert.equal(saved.output_sha, sha256(saved.payload));
  const generated = { id: saved.event_id, attempt: 2, parent_id: events('plan')[0].id,
    status: 'succeeded', code: null, input_sha: saved.input_sha, output_sha: saved.output_sha };
  assert.deepEqual(events('code_0'), [generated]);

  const build = await buildV2({ plan, candidate, assets: [] });
  const expectedReplay = { digest: build.digest, files: [...build.files].map(([path, bytes]) => [path, bytes.toString('base64')]) };
  assert.deepEqual(replays, [expectedReplay]);
  const retryEvent = await retry(2);
  await runUntilFailed(3, 'QA_REQUEST_INVALID');
  assert.equal(events('worker').find(({ attempt }) => attempt === 3)?.parent_id, retryEvent);
  assert.ok(events('plan').some(({ attempt, status, parent_id }) =>
    attempt === 3 && status === 'resumed' && parent_id === savedPlan.event_id));
  const resumed = { ...generated, id: events('code_0')[1]?.id, attempt: 3, parent_id: saved.event_id, status: 'resumed' };
  assert.deepEqual(events('code_0'), [generated, resumed]);
  assert.deepEqual(loadPlan(), savedPlan);
  assert.deepEqual(loadCode(), saved);
  assert.deepEqual(calls, ['planner_0', 'coverage_0', 'code_0']);
  assert.deepEqual(replays, [expectedReplay, expectedReplay]);
  assert.deepEqual(events('qa_0').map(({ attempt, parent_id, status, code, input_sha }) =>
    [attempt, parent_id, status, code, input_sha]), [
    [2, saved.event_id, 'failed', 'QA_REQUEST_INVALID', build.digest],
    [3, saved.event_id, 'failed', 'QA_REQUEST_INVALID', build.digest],
  ]);

  // Keep the previously confirmed trace and digest while changing the stored bytes.
  db.prepare("UPDATE generation_checkpoints SET payload='{}' WHERE task_id=? AND stage='code_0'").run(task);
  await retry(3);
  await runUntilFailed(4, 'CHECKPOINT_INVALID');
  assert.deepEqual(events('code_0'), [generated, resumed]);
  assert.deepEqual(calls, ['planner_0', 'coverage_0', 'code_0']);
  assert.equal(replays.length, 2);
});

for (const [roleCode, wireFailure] of [
  ['ROLE_WIRE_JSON', { malformedJSON: 1 }],
  ['ROLE_STREAM_CUT', { wireEOF: 1 }],
]) {
  test(`worker retains a completed validation rejection before ${roleCode}`, async (t) => {
    const db = fixture(t);
    const { request, account } = taskApi(t, db);
    const owner = await account('owner');
    const task = addTask(db, owner.id);
    const calls = [];
    // Both failures occur on the next request before it has a terminal receipt.
    const metrics = { requests: 1, httpStatus: 200, upstreamTerminal: 0, wireFailure };
    const options = { db, bundle: {}, async roleRunner({ role }) {
      calls.push(role);
      if (role === 'code_0') throw new PiRoleError('ROLE_ARGUMENT_BYTES', { requests: 1, httpStatus: 200, upstreamTerminal: 1 });
      if (role === 'code_1') throw new PiRoleError(roleCode, metrics);
      return { result: roleResult(role) };
    } };
    const snapshot = () => ({ ...db.prepare('SELECT status,v2_run,error_code FROM generation_tasks WHERE id=?').get(task) });
    const start = async () => {
      const worker = createV2Worker(options);
      try { await until(() => snapshot().status === 'failed'); } finally { await worker.close(); }
    };
    await start();
    assert.deepEqual(snapshot(), { status: 'failed', v2_run: 1, error_code: 'MODEL_UNCERTAIN' });
    const events = db.prepare("SELECT id,status,code,details,output_sha FROM trace_events WHERE task_id=? AND phase=? AND role='model' ORDER BY id");
    const loadCheckpoint = db.prepare('SELECT event_id,output_sha,payload FROM generation_checkpoints WHERE task_id=? AND stage=?');
    const [rejected] = events.all(task, 'code_0');
    assert.equal(rejected.status, 'failed');
    assert.equal(rejected.code, 'CODE_INVALID');
    assert.equal(JSON.parse(rejected.details).metrics.upstreamTerminal, 1);
    const saved = loadCheckpoint.get(task, 'code_0');
    assert.ok(saved);
    assert.equal(saved.event_id, rejected.id);
    assert.equal(saved.output_sha, rejected.output_sha);
    assert.equal(saved.output_sha, sha256(saved.payload));
    const [uncertain] = events.all(task, 'code_1');
    assert.equal(uncertain.status, 'uncertain');
    assert.equal(uncertain.code, 'MODEL_UNCERTAIN');
    const details = JSON.parse(uncertain.details);
    assert.equal(details.roleCode, roleCode);
    assert.deepEqual(details.metrics, metrics);
    assert.equal(loadCheckpoint.get(task, 'code_1'), undefined);

    const retryPath = `/api/v1/tasks/${task}/retry`;
    const retry = (reason) => request(retryPath, { ...owner, payload: { attempt: 1, reason } });
    const unconfirmed = await retry('SERVICE_RESTORED');
    assert.equal(unconfirmed.statusCode, 409);
    assert.equal(unconfirmed.json().error.code, 'CONFIRM_MODEL_RETRY');
    assert.equal(snapshot().status, 'failed');
    assert.equal((await retry('RETRY_UNCERTAIN')).statusCode, 202);
    await start();
    assert.deepEqual(snapshot(), { status: 'failed', v2_run: 2, error_code: 'MODEL_UNCERTAIN' });
    assert.deepEqual(loadCheckpoint.get(task, 'code_0'), saved);
    assert.deepEqual(events.all(task, 'code_0').map(({ status }) => status), ['failed', 'resumed']);
    assert.deepEqual(calls, ['planner_0', 'coverage_0', 'code_0', 'code_1', 'code_1']);
  });
}

test('operator permission is enforced server-side and owner retry is private and idempotent', async (t) => {
  const db = fixture(t);
  const { request, account } = taskApi(t, db);
  const owner = await account('owner');
  const player = await account('player');
  const id = randomUUID();
  db.prepare(`INSERT INTO generation_tasks(id,owner_id,prompt,status,created_at,updated_at,v2_run,error_code,error_message)
    VALUES (?,?,?,'failed',?,?,1,'MODEL_UNCERTAIN','Model result unavailable.')`).run(id, owner.id, 'PRIVATE_BRIEF', iso(), iso());
  const lookup = `/api/v1/admin/trace?kind=task&id=${id}`;
  assert.equal((await request('/admin')).statusCode, 401);
  assert.equal((await request('/admin', player)).statusCode, 403);
  assert.equal((await request(`/api/v1/tasks/${id}/history`, player)).statusCode, 404);
  assert.doesNotMatch((await request('/api/v1/tasks', owner)).body, /PRIVATE_BRIEF/);
  db.prepare('INSERT INTO operators VALUES (?,?)').run(player.id, iso());
  assert.equal((await request('/admin', player)).statusCode, 200);
  assert.equal((await request(lookup, player)).json().task.id, id);
  const retry = `/api/v1/tasks/${id}/retry`;
  assert.equal((await request(retry, { ...owner, payload: { attempt: 1, reason: 'SERVICE_RESTORED' } })).statusCode, 409);
  const params = { ...owner, payload: { attempt: 1, reason: 'RETRY_UNCERTAIN' } };
  const responses = await Promise.all([request(retry, params), request(retry, params)]);
  assert.deepEqual(responses.map((r) => r.statusCode), [202, 202]);
  assert.deepEqual(responses[0].json(), responses[1].json());
  assert.equal(db.prepare('SELECT count(*) AS n FROM generation_retries').get().n, 1);
});

test('interrupted immutable upload compares bytes and does not write an existing object again', async (t) => {
  const db = fixture(t);
  const key = 'bundles/game/version/manifest.json';
  let existing;
  let writes = 0;
  const storage = stagingStorage({ async readObject() { return existing; }, async putObject(_key, _type, bytes) { writes++; existing = { bytes }; } }, db);
  const bytes = Buffer.from('verified');
  await storage.putObject(key, 'application/json', bytes);
  await storage.putObject(key, 'application/json', bytes);
  assert.equal(writes, 1);
  await assert.rejects(storage.putObject(key, 'application/json', Buffer.from('altered!')), { code: 'ARTIFACT_INTEGRITY' });
});
