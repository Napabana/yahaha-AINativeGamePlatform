import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import { migrate, openDatabase } from '../src/db.js';
import { iso, sha256 } from '../src/http.js';
import { finishTrace, saveCheckpoint, trace } from '../src/trace.js';

const origin = 'http://localhost:8080';
const key = 'FIXTURE_PROVIDER_CREDENTIAL';

async function fixture(t) {
  const db = openDatabase(':memory:');
  migrate(db);
  const app = createApp({ db, storage: {}, model: { getKey: () => key }, appOrigin: origin,
    runtimeOrigin: 'http://127.0.0.1:8081', closeDependencies: () => db.close() });
  t.after(() => app.close());
  const get = (url, cookie) => app.inject({ url, headers: { host: 'localhost:8080', ...(cookie && { cookie }) } });
  async function account(name, operator = false) {
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/register', headers: { host: 'localhost:8080', origin },
      payload: { email: `${name}@example.test`, displayName: name, password: randomUUID() } });
    assert.equal(res.statusCode, 201, res.body);
    const { id } = res.json().user;
    if (operator) db.prepare('INSERT INTO operators VALUES (?,?)').run(id, iso());
    return { id, cookie: res.headers['set-cookie'].split(';')[0] };
  }
  return { db, get, account };
}

function insertTask(db, owner, runs) {
  const id = randomUUID();
  db.prepare(`INSERT INTO generation_tasks(id,owner_id,prompt,status,attempt,v2_run,created_at,updated_at)
    VALUES (?,?,?,'failed',1,?,?,?)`).run(id, owner, 'Private game brief', runs, iso(), iso());
  return id;
}
function save(db, taskId, attempt, phase, role, payload, parent) {
  const input = sha256(phase);
  const id = trace(db, { taskId, attempt, phase, role, parent, input });
  const output = saveCheckpoint(db, { id: taskId, v2_run: attempt }, phase, input, payload, id);
  finishTrace(db, id, payload.issue ? 'failed' : 'succeeded', { code: payload.issue, details: payload.evidence, output });
  return id;
}
const module = (path, code) => ({ path: `modules/${path}.js`, code });

test('operator compares linked legacy, resumed and failed QA evidence across task attempts', async (t) => {
  const { db, get, account } = await fixture(t);
  const owner = await account('owner');
  const operator = await account('operator', true);
  const id = insertTask(db, owner.id, 3);
  const foreign = insertTask(db, owner.id, 1);
  const foreignEvent = trace(db, { taskId: foreign, phase: 'worker', role: 'worker', attempt: 1, status: 'failed' });
  const gap = trace(db, { taskId: id, phase: 'worker', role: 'worker', attempt: 1, status: 'failed', code: 'WORKER_INTERRUPTED' });
  const plan = { data: { cases: [{ name: `<b>${key}</b>`, seed: 7, expect: 'win', checks: [0],
    steps: [{ mode: 'touch', key: 'Space', ticks: 3 }] }] } };
  save(db, id, 2, 'plan', 'orchestrator', plan);
  const first = { data: { modules: [module('main', 'export const speed = 1;'), module('old', 'export const removed = true;')] } };
  const second = { data: { modules: [module('main', `export const speed = 2;\n// <img src=x>\n${'z\n'.repeat(100)}`),
    module('new', `export const string = '${key}';`)] } };
  const frame = (color) => sharp({ create: { width: 640, height: 360, channels: 3, background: color } }).png().toBuffer();
  const [oldFrame, newFrame] = await Promise.all([frame('#000000'), frame('#ffffff')]);
  const image = (bytes) => ['evidence/0-start.png', bytes.toString('base64')];
  const code0 = save(db, id, 2, 'code_0', 'model', first);
  const qa0 = save(db, id, 2, 'qa_0', 'browser-qa', { data: { images: [image(oldFrame)],
    report: { replay: [{ inputs: 1, outcome: 'win', start: sha256(oldFrame) }] } } }, code0);
  function resume(phase, role, event) {
    const row = db.prepare('SELECT input_sha,output_sha FROM trace_events WHERE id=?').get(event);
    return trace(db, { taskId: id, phase, role, attempt: 3, parent: event, status: 'resumed', input: row.input_sha, output: row.output_sha });
  }
  resume('code_0', 'model', code0);
  const resumed = resume('qa_0', 'browser-qa', qa0);
  const code1 = save(db, id, 3, 'code_1', 'model', second);
  const qa1 = trace(db, { taskId: id, phase: 'qa_1', role: 'browser-qa', attempt: 3, parent: code1 });
  const failure = { issue: 'BROWSER_CAPTURE_TIMEOUT', evidence: { scenario: 0, instruction: 0, observed: 'playing', stage: 'capture' },
    privateFrames: [image(newFrame)] };
  const payload = JSON.stringify(failure);
  db.prepare('INSERT INTO qa_retry_evidence VALUES (?,?,?)').run(qa1, payload, sha256(payload));
  finishTrace(db, qa1, 'failed', { code: failure.issue, output: sha256(payload) });

  const base = `/api/v1/admin/tasks/${id}`;
  const path = `${base}/comparison`;
  assert.equal((await get(path)).statusCode, 401);
  assert.equal((await get(path, owner.cookie)).statusCode, 403);
  assert.equal((await get('/admin-evidence.js', owner.cookie)).statusCode, 403);
  assert.match((await get(`/admin?kind=task&id=${id}`, operator.cookie)).body, /admin-evidence\.js/);
  const list = await get(path, operator.cookie);
  assert.equal(list.statusCode, 200, list.body);
  assert.deepEqual(list.json().choices.map(({ id, attempt }) => [id, attempt]), [[gap, 1], [qa0, 2], [resumed, 3], [qa1, 3]]);
  assert.equal((await get(`${path}?before=${qa0}&after=${foreignEvent}`, operator.cookie)).statusCode, 404);
  assert.equal((await get(`${path}?before=${qa0}&after=${qa0}`, operator.cookie)).statusCode, 400);
  const res = await get(`${path}?before=${qa0}&after=${qa1}`, operator.cookie);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.match(res.headers['content-security-policy'], /sandbox/);
  assert.doesNotMatch(res.body, new RegExp(key));
  const data = res.json();
  assert.deepEqual(data.modules.map(({ path, change }) => [path, change]), [
    ['modules/main.js', 'changed'], ['modules/new.js', 'added'], ['modules/old.js', 'removed'],
  ]);
  assert.equal(data.modules[0].before.sha256, sha256(first.data.modules[0].code));
  assert.equal(data.modules[0].after.bytes, Buffer.byteLength(second.data.modules[0].code));
  assert.equal(data.modules[0].text.after.truncated, true);
  assert.ok(data.modules[0].text.after.lines.length <= 18);
  assert.equal(data.modules[1].text.withheld, true);
  assert.equal(data.scenarios[0].before.recorded.outcome, 'win');
  assert.equal(data.scenarios[0].after.failure.outcome, 'playing');
  assert.equal(data.after.failure.error, 'BROWSER_CAPTURE_TIMEOUT');
  assert.deepEqual(data.after.missing, ['replayReport']);
  assert.equal(data.screenshots[0].changed, true);
  const screenshot = data.screenshots[0].after.url;
  assert.equal((await get(screenshot, owner.cookie)).statusCode, 403);
  const imageResponse = await get(screenshot, operator.cookie);
  assert.equal(imageResponse.statusCode, 200, imageResponse.body);
  assert.equal(imageResponse.headers['content-type'], 'image/png');
  assert.equal(sha256(imageResponse.rawPayload), sha256(newFrame));
  assert.equal((await get(screenshot.replace(id, foreign), operator.cookie)).statusCode, 404);
  const reused = (await get(`${path}?before=${qa0}&after=${resumed}`, operator.cookie)).json();
  assert.equal(reused.after.status, 'resumed');
  assert.ok(reused.modules.length && reused.modules.every((item) => item.change === 'unchanged'));
  assert.equal(reused.screenshots[0].changed, false);
  const historical = (await get(`${path}?before=${gap}&after=${qa0}`, operator.cookie)).json();
  assert.ok(historical.before.missing.includes('modules'));
  assert.ok(historical.modules.length && historical.modules.every((item) => item.change === 'unknown'));
  const legacy = await get(`${base}/candidates/code_1`, operator.cookie);
  assert.equal(legacy.statusCode, 200, legacy.body);
  assert.doesNotMatch(legacy.body, new RegExp(key));
  assert.equal(legacy.json().modules[1].code, '[redacted]');
  assert.equal(db.prepare('SELECT payload FROM generation_checkpoints WHERE task_id=? AND stage=?').get(id,'code_1').payload,
    JSON.stringify(second));
  db.prepare("UPDATE qa_retry_evidence SET payload='{}' WHERE event_id=?").run(qa1);
  assert.equal((await get(screenshot, operator.cookie)).statusCode, 404);
});
