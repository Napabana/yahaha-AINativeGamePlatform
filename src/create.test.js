import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from './app.js';
import { migrate, openDatabase } from './db.js';
import { validateScene } from './web/scene-contract.js';

const origin = 'http://localhost:8080';
const scene = () => ({ dslVersion: 1, grid: { width: 8, height: 8, walls: [] },
  player: { x: 0, y: 0, speed: 3, health: 2 }, entities: [{ id: 'gem', x: 2, y: 0, type: 'collectible' }],
  rules: { win: { kind: 'collect', target: 1 } }, palette: { background: '#121212', wall: '#bbbbbb', player: '#ffffff', accent: '#ffcc77' } });

test('validator denies unknown fields, unlisted images, conflicting rules and unreachable goals', () => {
  assert.equal(validateScene(scene(), [], 'collect'), null);
  assert.match(validateScene({ ...scene(), script: 'untrusted' }, []), /field/);
  const draft = scene();
  draft.player.sprite = `assets/${randomUUID()}.png`;
  assert.match(validateScene(draft, []), /supplied sprite/);
  assert.match(validateScene(draft, [draft.player.sprite], 'reachExit'), /win kind/);
  draft.grid.walls = [{ x: 1, y: 0 }, { x: 0, y: 1 }];
  assert.match(validateScene(draft, [draft.player.sprite]), /reach enough/);
});

test('private task access, missing company configuration and lease expiry use real API and SQLite', async (t) => {
  const db = openDatabase(':memory:');
  migrate(db);
  const model = { endpoint: 'http://gateway.example.invalid/v1/responses', name: 'gpt-6.2-sol', getKey: () => undefined };
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected upstream request'); });
  const app = createApp({ db, appOrigin: origin, runtimeOrigin: 'http://127.0.0.1:8081',
    checkDatabase() {}, storage: { async check() {} }, model,
    manifestKey: Buffer.alloc(32).toString('hex'), manifestKeyId: 'test', closeDependencies: () => db.close() });
  t.after(() => app.close());
  async function request(url, { method = 'GET', cookie, key, body } = {}) {
    const reply = await app.inject({ method, url, payload: body, headers: { host: 'localhost:8080', origin,
      ...(cookie && { cookie }), ...(key && { 'idempotency-key': key }) } });
    return { status: reply.statusCode, headers: reply.headers, data: reply.body ? reply.json() : null };
  }
  async function account(label) {
    const reply = await request('/api/v1/auth/register', { method: 'POST', body: { email: `${label}@example.test`, displayName: label, password: randomUUID() } });
    assert.equal(reply.status, 201);
    return { cookie: reply.headers['set-cookie'].split(';')[0], id: reply.data.user.id };
  }
  const a = await account('creator-a');
  const b = await account('creator-b');
  const id = randomUUID();
  const url = `/api/v1/tasks/${id}`;
  const now = new Date().toISOString();
  const past = new Date(Date.now()-60_000).toISOString();
  db.prepare(`INSERT INTO generation_tasks(id,owner_id,prompt,status,attempt,current_step,lease_token,lease_until,deadline_at,created_at,updated_at)
    VALUES (?,?,?,'running',2,'planner',?,?,?,?,?)`).run(id, a.id, 'A small game', randomUUID(), past, new Date(Date.now()+60_000).toISOString(), past, now);
  db.prepare(`INSERT INTO agent_steps(task_id,run_attempt,seq,role,status,summary,input_json,started_at)
    VALUES (?,2,1,'planner','running','Planning.','{}',?)`).run(id, now);
  assert.equal((await request(url)).status, 401);
  for (const path of ['', '/steps', '/preview']) assert.equal((await request(url+path, { cookie: b.cookie })).status, 404);
  const health = await request('/health/generation');
  assert.equal(health.status, 503);
  assert.equal(health.data.error.code, 'MODEL_UNAVAILABLE');
  model.getKey = () => randomUUID();
  assert.equal((await request('/health/generation')).status, 200);
  model.getKey = () => undefined;
  const key = randomUUID();
  const offline = await request('/api/v1/tasks', { method: 'POST', cookie: a.cookie, key, body: { prompt: 'A small game', assets: [] } });
  assert.equal(offline.status, 503);
  assert.equal(offline.data.error.code, 'MODEL_UNAVAILABLE');
  assert.equal(db.prepare('SELECT count(*) AS n FROM idempotency_keys WHERE key=?').get(key).n, 0);
  assert.equal(fetch.mock.callCount(), 0);
  let snapshot;
  for (let attempt = 0; attempt < 40; attempt++) {
    snapshot = (await request(url, { cookie: a.cookie })).data;
    if (snapshot.status === 'failed') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(snapshot.error?.code, 'WORKER_INTERRUPTED');
  assert.equal((await request(url+'/steps', { cookie: a.cookie })).data.steps[0].status, 'failed');
  assert.equal((await request(url+'/preview', { cookie: a.cookie })).status, 409);
});
