import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import sharp from 'sharp';
import { createApp } from './app.js';
import { bundles } from './bundles.js';
import { migrate, openDatabase } from './db.js';
import { iso, sha256 } from './http.js';
import { stagingStorage } from './staging.js';
import { createV2Worker } from './v2-generation.js';

const origin = 'http://localhost:8080';
const manifestKey = '11'.repeat(32);
const manifestKeyId = 'test';
const prompt = 'Move right to cross the finish line.';
const plan = { title: 'Finish line', description: prompt, objective: prompt, tags: ['race'], assets: [],
  requirements: [{ quote: prompt, design: 'Move a square right.' }], controls: [{ key: 'ArrowRight', en: 'Right', zh: '右' }],
  cases: ['keyboard', 'touch'].map((mode) => ({ name: mode, checks: [0], seed: 1,
    steps: [{ mode, key: 'ArrowRight', ticks: 12 }], expect: 'win' })) };
const candidate = { modules: [{ path: 'modules/main.js', code: 'export function createGame() {}' }] };

async function frame(x) {
  const pixels = Buffer.alloc(640 * 360 * 3);
  for (let y = 120; y < 200; y++) {
    const start = (y * 640 + x) * 3;
    pixels.fill(255, start, start + 80 * 3);
  }
  return sharp(pixels, { raw: { width: 640, height: 360, channels: 3 } }).png().toBuffer();
}
async function waitFor(check) {
  const limit = Date.now() + 8000;
  while (Date.now() < limit) {
    const result = check();
    if (result) return result;
    await delay(25);
  }
  assert.fail('Timed out waiting for recovery');
}

test('staged worker restart commits one private draft and public Play traces the published bytes', async (t) => {
  const db = openDatabase(':memory:');
  migrate(db);
  const objects = new Map();
  const storage = {
    bucket: 'local-fixtures',
    async putObject(key, type, bytes) {
      assert.equal(objects.has(key), false, `Unexpected second write to ${key}`);
      objects.set(key, { type, bytes: Buffer.from(bytes) });
      return true;
    },
    async readObject(key, type, max) {
      const value = objects.get(key);
      if (!value) return null;
      return value.type === type && value.bytes.length <= max ? value : { corrupt: true };
    },
  };
  const app = createApp({ db, storage, appOrigin: origin, runtimeOrigin: 'http://127.0.0.1:8081',
    manifestKey, manifestKeyId, closeDependencies: () => db.close() });
  t.after(() => app.close());
  const get = (url, headers = {}) => app.inject({ url, headers: { host: 'localhost:8080', ...headers } });
  const post = (url, payload, headers = {}) => app.inject({ method: 'POST', url, payload, headers: { host: 'localhost:8080', origin, ...headers } });
  async function account(displayName) {
    const res = await post('/api/v1/auth/register', { displayName, email: `${displayName}@example.test`, password: randomUUID() });
    assert.equal(res.statusCode, 201);
    return { id: res.json().user.id, headers: { cookie: res.headers['set-cookie'].split(';')[0] } };
  }
  const owner = await account('creator');
  const player = await account('player');
  const taskId = randomUUID();
  db.prepare("INSERT INTO generation_tasks(id,owner_id,prompt,status,created_at,updated_at,v2_run) VALUES (?,?,?,'pending',?,?,0)")
    .run(taskId, owner.id, prompt, iso(), iso());
  const frames = await Promise.all([10, 80, 200, 40].map(frame));
  const [start, progress, end, without] = frames.map(sha256);
  const images = plan.cases.flatMap((_, index) => ['start','progress','end','idle'].map((stage, i) =>
    [`evidence/${index}-${stage}.png`, frames[i].toString('base64')]));
  const roles = [];
  let replays = 0;
  const fixture = { db, bundle: bundles({ db, storage: stagingStorage(storage, db), manifestKey, manifestKeyId }),
    async roleRunner({ role }) {
      roles.push(role);
      return { result: role === 'planner_0' ? plan : role === 'coverage_0' ? { status: 'covered', note: '' } : candidate };
    },
    async replay({ digest }) {
      replays++;
      return { images, report: { digest, replay: plan.cases.map(() => ({ start, progress, end, without, outcome: 'win', inputs: 1, effects: [[end, without]] })) } };
    },
  };
  let atBoundary = false;
  const first = createV2Worker({ ...fixture, async boundary(stage, _taskId, signal) {
    if (stage !== 'staged_upload') return;
    atBoundary = true;
    await delay(60_000, undefined, { signal });
  } });
  try {
    await waitFor(() => atBoundary);
    assert.equal(db.prepare('SELECT count(*) AS n FROM games').get().n, 0);
  } finally { await first.close(); }
  const keys = [...objects.keys()];
  assert.ok(keys.some((key) => key.endsWith('/manifest.json')));
  const second = createV2Worker(fixture);
  try { await waitFor(() => {
    const task = db.prepare('SELECT status,error_code FROM generation_tasks WHERE id=?').get(taskId);
    assert.notEqual(task.status, 'failed', `Recovery failed: ${task.error_code}`);
    return db.prepare('SELECT 1 FROM games WHERE source_task_id=?').get(taskId);
  }); }
  finally { await second.close(); }
  assert.deepEqual(roles, ['planner_0','coverage_0','code_0']);
  assert.equal(replays, 1);
  assert.deepEqual([...objects.keys()], keys);
  assert.equal(db.prepare('SELECT count(*) AS n FROM game_versions').get().n, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM generation_checkpoints WHERE stage='draft_commit'").get().n, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM trace_events WHERE phase='staged_upload' AND status='resumed'").get().n, 1);

  const preview = `/api/v1/tasks/${taskId}/preview`;
  assert.equal((await get(preview, player.headers)).statusCode, 404);
  const draft = await get(preview, owner.headers);
  assert.equal(draft.statusCode, 200);
  const { gameId, versionId, manifestUrl } = draft.json();
  const privateManifest = await get(manifestUrl, owner.headers);
  assert.ok(privateManifest.json().files.some(({ path }) => path === 'qa.json'));
  const game = `/api/v1/games/${gameId}`;
  const bundle = `${game}/versions/${versionId}/bundle/`;
  assert.equal((await get(`${bundle}manifest.json`, player.headers)).statusCode, 404);
  const publish = () => post(`${game}/publish`, { versionId }, { ...owner.headers, 'idempotency-key': taskId });
  const [published, duplicate] = await Promise.all([publish(), publish()]);
  assert.equal(published.statusCode, 200);
  assert.deepEqual(duplicate.json(), published.json());
  assert.equal(db.prepare('SELECT count(*) AS n FROM publish_records').get().n, 1);

  const sessionId = randomUUID();
  const session = (id, retryOf = null) => post(`${game}/play-session`, { sessionId: id, retryOf }, player.headers);
  const event = (id, phase, value = null) => post(`${game}/play-events`, { sessionId: id, phase, value }, player.headers);
  assert.equal((await session(sessionId)).statusCode, 200);
  assert.equal((await event(sessionId, 'load_start')).statusCode, 204);
  assert.equal((await event(sessionId, 'load_failed', 'LOAD_FAILED')).statusCode, 204);
  const retryId = randomUUID();
  assert.equal((await session(retryId, sessionId)).json().versionId, versionId);
  assert.equal((await event(retryId, 'load_start')).statusCode, 204);
  const publicManifest = await get(`${bundle}manifest.json`, { ...player.headers, 'x-play-session': retryId });
  assert.equal(publicManifest.statusCode, 200);
  assert.ok(publicManifest.json().files.some(({ path }) => path === 'modules/main.js'));
  for (const path of ['qa.json','plan.json','evidence/0-start.png']) {
    assert.equal(publicManifest.json().files.some((item) => item.path === path), false);
    assert.equal((await get(`${bundle}${path}`, player.headers)).statusCode, 404);
  }
  for (const [phase, value] of [['load_success'], ['game_start'], ['game_end', 'win'], ['game_exit']]) {
    assert.equal((await event(retryId, phase, value)).statusCode, 204);
    assert.equal((await event(retryId, phase, value)).statusCode, 204);
  }
  const events = db.prepare('SELECT * FROM trace_events WHERE session_id=? ORDER BY id').all(retryId);
  assert.deepEqual(events.map(({ phase }) => phase), ['page_view','load_start','bundle_read','load_success','game_start','game_end','game_exit']);
  assert.equal(events[0].parent_id, db.prepare("SELECT id FROM trace_events WHERE session_id=? AND phase='load_failed'").get(sessionId).id);
  assert.equal(events[2].parent_id, events[1].id);
  assert.equal(events[2].output_sha, sha256(publicManifest.rawPayload));
  assert.equal(events[2].request_id, publicManifest.headers['x-request-id']);
  assert.ok(events.every((event) => event.version_id === versionId));
});
