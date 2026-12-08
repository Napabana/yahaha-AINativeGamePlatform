import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../src/app.js';
import { migrate, openDatabase } from '../src/db.js';
import { iso } from '../src/http.js';
import { budgetSummary, reserveRoleCall } from '../src/token-budget.js';
import { finishTrace, trace } from '../src/trace.js';

const origin = 'http://localhost:8080';
const admin = '/api/v1/admin';

async function fixture(t) {
  const db = openDatabase(':memory:');
  migrate(db);
  const app = createApp({ db, storage: {}, appOrigin: origin, runtimeOrigin: 'http://127.0.0.1:8081', closeDependencies: () => db.close() });
  t.after(() => app.close());
  const request = (url, cookie, payload, headers = {}) => app.inject({
    url, method: payload ? 'POST' : 'GET', payload,
    headers: { host: 'localhost:8080', origin, ...(cookie && { cookie }), ...headers },
  });
  async function account(name) {
    const response = await request('/api/v1/auth/register', null, {
      displayName: name, email: `${name}@example.test`, password: randomUUID(),
    });
    assert.equal(response.statusCode, 201);
    return { id: response.json().user.id, cookie: response.headers['set-cookie'].split(';')[0] };
  }
  const owner = await account('author');
  const other = await account('reviewer');
  const taskId = randomUUID();
  db.prepare(`INSERT INTO generation_tasks(id,owner_id,prompt,status,attempt,v2_run,error_code,created_at,updated_at)
    VALUES (?,?,?,'failed',1,1,'MODEL_UNCERTAIN',?,?)`).run(taskId, owner.id, 'Private input', iso(), iso());
  return { db, request, owner, other, taskId };
}

test('history reconciles a finalized event while the owner stream replays only newer IDs', async (t) => {
  const { db, request, owner, other, taskId } = await fixture(t);
  const root = `/api/v1/tasks/${taskId}`;
  const first = trace(db, { taskId, attempt: 1, phase: 'code_0', role: 'model' });
  assert.equal((await request(`${root}/history`, owner.cookie)).json().events[0].status, 'running');
  finishTrace(db, first, 'failed', { code: 'CODE_INVALID', details: { roleCode: 'ROLE_TOOL_FIELD',
    model: 'internal-model', metrics: { responseBytes: 22, rawPayload: 'Private input' }, rawPayload: 'Private input' } });
  const second = trace(db, { taskId, attempt: 1, parent: first, phase: 'code_1', role: 'model' });
  trace(db, { taskId, phase: 'bundle_read', role: 'object-storage', status: 'succeeded' });
  const url = `${root}/events?after=0`;
  assert.equal((await request(url, other.cookie)).statusCode, 404);
  const stream = await request(url, owner.cookie, null, { 'last-event-id': String(first) });
  assert.match(stream.headers['content-type'], /^text\/event-stream/);
  assert.deepEqual([...stream.body.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1])), [second]);
  const response = await request(`${root}/history`, owner.cookie);
  const snapshot = response.json();
  assert.deepEqual(snapshot.events.map(({ id, status }) => [id, status]), [[first, 'failed'], [second, 'running']]);
  assert.deepEqual(snapshot.events[0].diagnostic, { roleCode: 'ROLE_TOOL_FIELD', responseBytes: 22 });
  assert.doesNotMatch(response.body, /Private input|internal-model|rawPayload/);
});

test('operator retry is authorized, confirmed and audited only once', async (t) => {
  const { db, request, other, taskId } = await fixture(t);
  const root = `${admin}/tasks/${taskId}/retry`;
  const confirmed = { attempt: 1, reason: 'RETRY_UNCERTAIN' };
  assert.equal((await request(root, other.cookie, confirmed)).statusCode, 403);
  db.prepare('INSERT INTO operators VALUES (?,?)').run(other.id, iso());
  assert.equal((await request(root, other.cookie, { attempt: 1, reason: 'SERVICE_RESTORED' })).statusCode, 409);
  const results = await Promise.all([request(root, other.cookie, confirmed), request(root, other.cookie, confirmed)]);
  assert.deepEqual(results.map(({ statusCode }) => statusCode), [202, 202]);
  assert.deepEqual(results[0].json(), results[1].json());
  const { items } = (await request(`${admin}/audit?target=${taskId}`, other.cookie)).json();
  assert.equal(items.length, 1);
  assert.equal(items[0].action, 'task-retry');
  assert.equal(items[0].actor_id, other.id);
  assert.equal(items[0].reason, confirmed.reason);
  assert.deepEqual(JSON.parse(items[0].before_json), { status: 'failed', attempt: 1, code: 'MODEL_UNCERTAIN' });
  assert.deepEqual(JSON.parse(items[0].after_json), { status: 'pending', eventId: results[0].json().eventId });
});

test('owner retry preserves the unknown token hold, requires confirmation and enforces both bounds', async (t) => {
  const { db, request, owner, taskId } = await fixture(t);
  const root = `/api/v1/tasks/${taskId}/retry`;
  const lease = randomUUID();
  const now = () => iso(Date.now());
  db.prepare(`UPDATE generation_tasks SET status='running',error_code=NULL,deadline_at=?,lease_token=?,lease_until=? WHERE id=?`)
    .run(iso(Date.now() + 120_000), lease, iso(Date.now() + 60_000), taskId);
  const phase = 'code_0';
  const eventId = trace(db, { taskId, attempt: 1, phase, role: 'model' });
  assert.equal(reserveRoleCall(db, { id: taskId, owner_id: owner.id, v2_run: 1, lease_token: lease }, eventId, phase, 750, 1000), null);
  finishTrace(db, eventId, 'uncertain', { code: 'MODEL_UNCERTAIN' });
  const fail = (attempt) => db.prepare(`UPDATE generation_tasks SET v2_run=?,status='failed',lease_token=NULL,lease_until=NULL,
    error_code='MODEL_UNCERTAIN',finished_at=?,updated_at=? WHERE id=?`).run(attempt, now(), now(), taskId);
  fail(1);
  const totals = budgetSummary(db, owner.id);
  assert.equal(totals.unknown, 750);
  const post = (attempt, reason = 'RETRY_UNCERTAIN') => request(root, owner.cookie, { attempt, reason });
  assert.equal((await request(root, null, { attempt: 1, reason: 'RETRY_UNCERTAIN' })).statusCode, 401);
  const unconfirmed = await post(1, 'SERVICE_RESTORED');
  assert.equal(unconfirmed.statusCode, 409);
  assert.equal(unconfirmed.json().error.code, 'CONFIRM_MODEL_RETRY');
  const confirmed = await post(1);
  assert.equal(confirmed.statusCode, 202, confirmed.body);
  const conflicting = await post(1, 'SERVICE_RESTORED');
  assert.equal(conflicting.json().error.code, 'RETRY_CONFLICT');
  fail(8);
  assert.equal((await post(8)).statusCode, 409);
  fail(2);
  assert.equal((await post(2)).statusCode, 202);
  fail(3);
  assert.equal((await post(3)).statusCode, 409);
  assert.deepEqual((await post(1)).json(), confirmed.json());
  assert.equal(db.prepare('SELECT count(*) AS n FROM generation_retries WHERE task_id=?').get(taskId).n, 2);
  assert.deepEqual(budgetSummary(db, owner.id), totals);
});
