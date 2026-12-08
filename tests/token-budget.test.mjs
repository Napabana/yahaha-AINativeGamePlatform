import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { createApp } from '../src/app.js';
import { migrate, openDatabase } from '../src/db.js';
import { iso } from '../src/http.js';
import { companyStream } from '../src/pi-role-stream.js';
import { budgetSummary, gatewayUsage, reserveRoleCall, settleRoleCall } from '../src/token-budget.js';
import { withTokenCall } from '../src/token-wire.js';
import { trace } from '../src/trace.js';

const makeUser = (db) => {
  const id = randomUUID();
  db.prepare('INSERT INTO users VALUES (?,?,?,?,?)').run(id, `${id}@example.test`, 'Creator', 'disabled', iso());
  return id;
};
function roleCall(db, task, phase) {
  const eventId = trace(db, { taskId: task.id, attempt: task.v2_run, phase, role: 'model' });
  return { task, eventId, phase };
}
function activeCall(db, owner, phase = 'code_1') {
  const id = randomUUID();
  const lease = randomUUID();
  db.prepare(`INSERT INTO generation_tasks(id,owner_id,prompt,status,attempt,v2_run,created_at,updated_at,deadline_at,lease_token,lease_until)
    VALUES (?,?,?,'running',1,1,?,?,?,?,?)`).run(id, owner, 'A game', iso(), iso(), iso(Date.now() + 120_000), lease, iso(Date.now() + 60_000));
  return roleCall(db, { id, owner_id: owner, v2_run: 1, lease_token: lease }, phase);
}
function leave(db, task) {
  db.prepare("UPDATE generation_tasks SET status='failed',lease_token=NULL,lease_until=NULL,updated_at=? WHERE id=?").run(iso(), task.id);
}
const ledger = (db, eventId) => db.prepare('SELECT * FROM model_token_calls WHERE event_id=?').get(eventId);

function race(path, call, barrier) {
  const dbModule = new URL('../src/db.js', import.meta.url).href;
  const ledgerModule = new URL('../src/token-budget.js', import.meta.url).href;
  const source = `import { parentPort, workerData } from 'node:worker_threads';
    import { openDatabase } from ${JSON.stringify(dbModule)};
    import { reserveRoleCall } from ${JSON.stringify(ledgerModule)};
    const db = openDatabase(workerData.path);
    const shared = new Int32Array(workerData.barrier);
    if (Atomics.add(shared, 0, 1) === 0) Atomics.wait(shared, 0, 1, 3000);
    else Atomics.notify(shared, 0);
    const { task, eventId, phase } = workerData.call;
    const result = reserveRoleCall(db, task, eventId, phase, 700, 2000);
    db.close();
    parentPort.postMessage(result);`;
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(source)}`), { workerData: { path, call, barrier } });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => { if (code) reject(new Error(`reservation worker exited with ${code}`)); });
  });
}

test('account reservations serialize across connections and survive a restart and lease loss', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'yahaha-token-ledger-'));
  const path = join(dir, 'test.sqlite');
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  let db = openDatabase(path);
  try {
    migrate(db);
    const owner = makeUser(db);
    db.prepare('INSERT INTO account_token_policy VALUES (?,1000,1)').run(owner);
    // An account can have only one active task. Race distinct calls on that task.
    const first = activeCall(db, owner, 'perception_0');
    const calls = [first, roleCall(db, first.task, 'code_1')];
    const barrier = new SharedArrayBuffer(4);
    const answers = await Promise.all(calls.map((call) => race(path, call, barrier)));
    assert.equal(answers.filter((answer) => answer === null).length, 1);
    assert.ok(answers.includes('ROLE_ACCOUNT_BUDGET'));
    const winner = calls[answers.indexOf(null)], loser = calls[answers.indexOf('ROLE_ACCOUNT_BUDGET')];
    db.close();
    db = openDatabase(path);
    assert.equal(migrate(db), 0);
    assert.equal(budgetSummary(db, owner).reserved, 700);
    assert.equal(reserveRoleCall(db, winner.task, winner.eventId, winner.phase, 700, 1000), 'ROLE_CALL_ALREADY_RESERVED');
    leave(db, winner.task);
    assert.equal(ledger(db, winner.eventId).source, 'lease_ended');
    assert.equal(budgetSummary(db, owner).unknown, 700);
    assert.equal(reserveRoleCall(db, loser.task, loser.eventId, loser.phase, 700, 1000), 'ROLE_CANCELLED');
    const successor = activeCall(db, owner, loser.phase);
    assert.equal(reserveRoleCall(db, successor.task, successor.eventId, successor.phase, 700, 1000), 'ROLE_ACCOUNT_BUDGET');
    assert.equal(settleRoleCall(db, winner.eventId, gatewayUsage({ input_tokens: 50, output_tokens: 40 })), true);
    assert.equal(settleRoleCall(db, winner.eventId, gatewayUsage({ total_tokens: 90 })), false);
    assert.equal(settleRoleCall(db, winner.eventId, gatewayUsage({ total_tokens: 91 })), false);
    assert.equal(budgetSummary(db, owner).consumed, 90);
    assert.equal(reserveRoleCall(db, successor.task, successor.eventId, successor.phase, 700, 1000), null);
    db.prepare('UPDATE account_token_policy SET token_limit=10,revision=2 WHERE user_id=?').run(owner);
    assert.equal(budgetSummary(db, owner).available, 0);
    settleRoleCall(db, successor.eventId, gatewayUsage({ total_tokens: 720 }));
    assert.equal(budgetSummary(db, owner).consumed, 810);
    const resume = trace(db, { taskId: winner.task.id, attempt: 2, phase: winner.phase, role: 'model', status: 'resumed', parent: winner.eventId });
    assert.equal(ledger(db, resume), undefined);
  } finally { db.close(); }
});

test('bounded wire dispatch settles valid provider error receipts and holds incomplete usage', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  migrate(db);
  const owner = makeUser(db);
  const call = activeCall(db, owner, 'perception_0');
  const key = 'private-test-key';
  const script = [
    () => Response.json({ error: { message: key, usage: { input_tokens: 40, output_tokens: 10 } } }, { status: 503 }),
    () => new Response(`data: ${JSON.stringify({ type: 'response.failed', response: { status: 'failed', usage: { input_tokens: 20 } } })}\n\n`,
      { headers: { 'Content-Type': 'text/event-stream' } }),
    () => { throw new Error('network disappeared'); },
  ];
  let dispatches = 0;
  const mock = t.mock.method(globalThis, 'fetch', async () => script[dispatches++]());
  async function run(eventId, phase, { cancelled = false, images = false } = {}) {
    let checks = 0;
    const metrics = { requests: 0, responseBytes: 0, responseEvents: 0, usageKnown: 0, usage: {} };
    const failure = (code) => Object.assign(new Error(code), { code });
    await withTokenCall({ db, ...call, eventId, phase, timeoutMs: 2000 }, () => companyStream({
      endpoint: 'http://gateway.invalid/v1/responses', key, modelName: 'fixture', systemPrompt: 'Generate.',
      userMessage: images ? [{ type: 'input_text', text: '{}' }, { type: 'input_image', image_url: 'data:image/jpeg;base64,AA==' }] : '{}',
      tool: { name: 'submit_result', description: 'Result', parameters: {} },
      limits: { envelopeBytes: 8192, responseBytes: 8192 }, maxTokens: 1024, metrics, failure,
      checkActive: () => { if (++checks > 1 && cancelled) throw failure('ROLE_CANCELLED'); },
    }).result());
  }
  const event = (phase) => trace(db, { taskId: call.task.id, attempt: 1, phase, role: 'model' });
  await assert.rejects(run(call.eventId, call.phase, { images: true }), { code: 'ROLE_HTTP' });
  assert.equal(ledger(db, call.eventId).actual_tokens, 50);
  assert.ok(ledger(db, call.eventId).reserved_tokens > 65_536);
  await assert.rejects(run(call.eventId, call.phase), { code: 'ROLE_CALL_ALREADY_RESERVED' });
  const repair = event('code_1');
  await assert.rejects(run(repair, 'code_1'), { code: 'ROLE_UPSTREAM_FAILED' });
  assert.equal(ledger(db, repair).status, 'unknown');
  assert.equal(ledger(db, repair).input_tokens, 20);
  const disconnect = event('code_2');
  await assert.rejects(run(disconnect, 'code_2'), /network disappeared/);
  assert.equal(ledger(db, disconnect).status, 'unknown');
  const cancelled = event('coverage_0');
  await assert.rejects(run(cancelled, 'coverage_0', { cancelled: true }), { code: 'ROLE_CANCELLED' });
  assert.equal(ledger(db, cancelled).source, 'no_dispatch');
  assert.equal(mock.mock.callCount(), 3);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM model_token_calls').all()), new RegExp(key));
});

test('operator can reconcile confirmed usage exactly once and change account limits with a revision', async (t) => {
  const db = openDatabase(':memory:');
  migrate(db);
  const origin = 'http://localhost:8080';
  const app = createApp({ db, storage: {}, appOrigin: origin, runtimeOrigin: 'http://127.0.0.1:8081', closeDependencies: () => db.close() });
  t.after(() => app.close());
  const owner = makeUser(db);
  const call = activeCall(db, owner);
  assert.equal(reserveRoleCall(db, call.task, call.eventId, call.phase, 3000, 2000), null);
  settleRoleCall(db, call.eventId, gatewayUsage({ input_tokens: 50 }));
  const reg = await app.inject({ method: 'POST', url: '/api/v1/auth/register', headers: { host: 'localhost:8080', origin },
    payload: { email: 'operator@example.test', displayName: 'Operator', password: randomUUID() } });
  assert.equal(reg.statusCode, 201, reg.body);
  const cookie = reg.headers['set-cookie'].split(';')[0];
  const budget = `/api/v1/admin/users/${owner}/token-budget`;
  const post = (url, payload, key = randomUUID(), requestOrigin = origin) => app.inject({ method: 'POST', url, payload,
    headers: { host: 'localhost:8080', origin: requestOrigin, cookie, 'idempotency-key': key } });
  const get = (url) => app.inject({ url, headers: { host: 'localhost:8080', cookie } });
  assert.equal((await get(budget)).statusCode, 403);
  const path = `${budget}/${call.eventId}/reconcile`;
  const receipt = { tokens: 75, reason: 'PROVIDER_USAGE_CONFIRMED', confirmed: true };
  assert.equal((await post(path, receipt)).statusCode, 403);
  db.prepare('INSERT INTO operators VALUES (?,?)').run(reg.json().user.id, iso());
  assert.equal((await post(path, receipt, randomUUID(), 'http://127.0.0.1:8080')).statusCode, 403);
  assert.equal((await post(path, receipt)).statusCode, 409);
  leave(db, call.task);
  assert.equal((await post(path, { ...receipt, tokens: 0, reason: 'PROVIDER_NO_CHARGE_CONFIRMED' })).statusCode, 400);
  const idempotencyKey = randomUUID();
  const responses = await Promise.all([post(path, receipt, idempotencyKey), post(path, receipt, idempotencyKey)]);
  assert.deepEqual(responses.map((response) => response.statusCode), [200, 200]);
  assert.deepEqual(responses[0].json(), responses[1].json());
  assert.equal((await post(path, { ...receipt, tokens: 76 }, idempotencyKey)).statusCode, 409);
  assert.equal((await post(path, receipt)).statusCode, 409);
  assert.equal((await post(budget, { tokenLimit: 70, revision: 0 })).statusCode, 200);
  assert.equal((await post(budget, { tokenLimit: 80, revision: 0 })).statusCode, 409);
  const result = await get(budget);
  assert.equal(result.statusCode, 200, result.body);
  const { consumed, reserved, unknown, available, calls } = result.json();
  assert.deepEqual([consumed, reserved, unknown, available], [75, 0, 0, 0]);
  assert.deepEqual(calls[0].history.map(({ status }) => status), ['reserved', 'unknown', 'settled']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM admin_audit WHERE target_id=?').get(owner).n, 2);
});
