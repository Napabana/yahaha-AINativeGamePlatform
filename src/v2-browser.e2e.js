import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import sharp from 'sharp';
import { createApp } from './app.js';
import { bundles } from './bundles.js';
import { migrate, openDatabase } from './db.js';
import { iso } from './http.js';
import { stagingStorage } from './staging.js';
import { buildV2, digestFor } from './v2-artifact.js';
import { createV2Worker } from './v2-generation.js';
import { qaBudget, requestReplay } from './v2-queue.js';

const assetId = randomUUID();
const brief = 'Move the uploaded player to the right to win.';
const plan = { title: 'Finish', description: brief, objective: brief, tags: ['race'],
  assets: [{ id: assetId, purpose: 'Moving player' }], requirements: [{ quote: brief, design: 'Draw the PNG and move it to the right.' }],
  controls: [{ key: 'ArrowRight', en: 'Right', zh: '右' }], cases: ['keyboard','touch'].map((mode) => ({ name: mode, checks: [0], seed: 1,
    steps: [{ mode, key: 'ArrowRight', ticks: 2 }, { mode: 'wait', key: '', ticks: 2 }, { mode, key: 'ArrowRight', ticks: 2 }], expect: 'win' })) };
const main = `export function createGame({assets, modules}) {
  let x;
  const sprite = assets[${JSON.stringify(assetId)}];
  const { stride, paint } = modules['modules/track.js'];
  return {
    reset(seed) { x = 20 + seed; },
    update(dt, held, pressed) {
      if (held.has('ArrowRight')) x += stride;
      if (pressed.has('ArrowRight')) x += 24;
      return x >= 85 ? 'win' : 'playing';
    },
    draw(ctx) {
      ctx.fillStyle = '#193354'; ctx.fillRect(0, 0, 640, 360);
      paint(ctx);
      ctx.fillStyle = '#efffc0'; ctx.fillRect(122, 110, 8, 120);
      ctx.drawImage(sprite, x, 125, 32, 32);
      ctx.fillStyle = '#ee2255'; ctx.fillRect(0, 359, 640, 1);
    },
  };
}`;
const dots = JSON.stringify(Array.from({ length: 2600 }, (_, i) => [(i * 31) % 640, (i * 13) % 90 + 20, i % 2 ? '#344475' : '#475583']));
const track = `export const stride = 6;
const lights = ${dots};
export function paint(ctx) {
  for (const [x,y,color] of lights) { ctx.fillStyle = color; ctx.fillRect(x, y, 2, 2); }
}`;
const jobTimeout = qaBudget.queue + 10_000;
const replay = (build, signal) => requestReplay({ digest: build.digest,
  files: [...build.files].map(([path, bytes]) => [path, bytes.toString('base64')]) }, signal);
const sprite = () => sharp({ create: { width: 8, height: 8, channels: 3, background: '#ffaa44' } }).png().toBuffer();
const candidate = (code, course = track) => ({ modules: [{ path: 'modules/main.js', code }, { path: 'modules/track.js', code: course }] });
async function run(source) {
  const signal = AbortSignal.timeout(jobTimeout);
  const build = await buildV2({ plan, candidate: candidate(source, 'export const stride = 6; export function paint() {}'),
    assets: [{ id: assetId }], readAsset: sprite, signal });
  return { reply: await replay(build, signal), build };
}

// Run inside the app container against its real isolated Chromium queue.
test('large game survives SQLite checkpoint reload, browser repair and public bundle verification', { timeout: 3 * jobTimeout + 30_000 }, async (t) => {
  assert.ok(Buffer.byteLength(track) > 40 * 1024 && Buffer.byteLength(track) < 64 * 1024);
  const failing = candidate(main.replace('x >= 85', 'x >= 500'));
  const partlyFixed = candidate(main);
  const fixed = candidate(main.replace('let x;', 'let x, elapsed;').replace('x = 20 + seed;', 'x = 20 + seed; elapsed = 0;')
    .replace("return x >= 85 ? 'win' : 'playing';", "elapsed++; return x >= 85 ? 'win' : elapsed >= 8 ? 'lose' : 'playing';")
    .replace('ctx.drawImage(sprite, x, 125, 32, 32);', 'ctx.drawImage(sprite, x, 125 + (elapsed ?? 0), 32, 32);'));
  const fullPlan = { ...plan, cases: [...plan.cases, { name: 'Time expires', checks: [0], seed: 5,
    steps: [{ mode: 'wait', key: '', ticks: 3 }, { mode: 'wait', key: '', ticks: 6 }], expect: 'lose' }] };
  const oversized = candidate(main, `/*${'界'.repeat(21_844)}x*/`);
  assert.equal(Buffer.byteLength(oversized.modules[1].code), 65_537);
  const db = openDatabase(':memory:');
  migrate(db);
  const site = 'http://localhost:8080';
  const manifestKey = '11'.repeat(32);
  const manifestKeyId = 'test';
  const objects = new Map();
  const storage = { bucket: 'local-fixtures', async readObject(key, type, max) {
    const value = objects.get(key);
    if (!value) return null;
    return value.type === type && value.bytes.length <= max ? value.bytes : { corrupt: true };
  }, async putObject(key, type, bytes) { assert.ok(!objects.has(key)); objects.set(key, { type, bytes: Buffer.from(bytes) }); return true; } };
  const app = createApp({ db, storage, appOrigin: site, runtimeOrigin: 'http://127.0.0.1:8081', manifestKey, manifestKeyId });
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks));
    requests.push({ path: req.url, request });
    const input = JSON.parse(request.input[0].content);
    const description = request.tools[0].description;
    const value = description === 'Planning gameplay and replay checks.' ? fullPlan :
      description === 'Checking coverage against the original brief.' ? { status: 'covered', note: '' } :
      input.brief.endsWith('Oversize fixture.') ? oversized : !input.candidate ? failing : input.candidate.modules[0].code === main ? fixed : partlyFixed;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed',
      usage: { input_tokens: 1000, output_tokens: 1200, total_tokens: 2200 },
      output: [{ type: 'function_call', name: 'submit_result', call_id: 'call_fixture', arguments: JSON.stringify(value) }] } })}\n\n`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let worker;
  t.after(async () => {
    await worker?.close();
    server.close();
    server.closeAllConnections();
    await app.close();
    db.close();
  });
  const request = (url, { method = 'GET', payload, headers = {} } = {}) => app.inject({ url, method, payload,
    headers: { host: 'localhost:8080', origin: site, ...headers } });
  const registration = await request('/api/v1/auth/register', { method: 'POST', payload: { email: 'creator@example.test',
    displayName: 'Creator', password: randomUUID() } });
  assert.equal(registration.statusCode, 201, registration.body);
  const owner = registration.json().user.id;
  const headers = { cookie: registration.headers['set-cookie'].split(';')[0] };
  const png = await sprite();
  // Seed a ready upload backed by the same byte and digest checks as a real upload.
  const { seedV2Upload } = await import('./v2-browser-fixture.js');
  seedV2Upload(db, objects, { id: assetId, owner, png });
  const addTask = (prompt) => {
    const id = randomUUID();
    db.prepare("INSERT INTO generation_tasks(id,owner_id,prompt,status,created_at,updated_at,v2_run) VALUES (?,?,?,'pending',?,?,0)")
      .run(id, owner, prompt, iso(), iso());
    db.prepare('INSERT INTO task_assets VALUES (?,?,?,?)').run(id, assetId, owner, 'Moving player');
    return id;
  };
  async function until(check, wait = jobTimeout) {
    const deadline = Date.now() + wait;
    while (Date.now() < deadline) {
      const value = check();
      if (value) return value;
      await delay(25);
    }
    assert.fail('Timed out waiting for worker');
  }
  const task = addTask(brief);
  const replays = [];
  const options = { db, model: { endpoint: `http://127.0.0.1:${server.address().port}/v1/responses`,
    name: 'gpt-6.2-sol', getKey: () => 'synthetic-browser-fixture-key' },
    bundle: bundles({ db, storage: stagingStorage(storage, db), manifestKey, manifestKeyId }),
    async replay(job, signal) { replays.push(job.digest); return requestReplay(job, signal); } };
  let stoppedAtCheckpoint = false;
  worker = createV2Worker({ ...options, async boundary(stage, _task, signal) {
    if (stage !== 'code_0') return;
    stoppedAtCheckpoint = true;
    await delay(60_000, undefined, { signal });
  } });
  await until(() => stoppedAtCheckpoint, 15_000);
  await worker.close();
  assert.deepEqual(replays, []);
  const checkpoint = db.prepare('SELECT * FROM generation_checkpoints WHERE task_id=? AND stage=?');
  const stored = checkpoint.get(task, 'code_0');
  assert.deepEqual(JSON.parse(stored.payload).data, failing);
  assert.equal(JSON.parse(stored.payload).evidence.metrics.usage.output, 1200);
  worker = createV2Worker(options);
  const status = db.prepare("SELECT * FROM generation_tasks WHERE id=? AND status IN ('succeeded','failed')");
  const result = await until(() => status.get(task), 3 * jobTimeout);
  assert.equal(result.status, 'succeeded', result.error_code);
  assert.equal(result.v2_run, 2);
  assert.equal(checkpoint.get(task, 'code_0').event_id, stored.event_id);
  const qa = JSON.parse(checkpoint.get(task, 'qa_2').payload).data;
  const [keyboard, touch, loss] = qa.report.replay;
  assert.deepEqual(keyboard, touch);
  assert.equal(touch.outcome, 'win');
  assert.equal(touch.inputs, 2);
  assert.equal(loss.outcome, 'lose');
  assert.equal(qa.images.length, 11);
  const frame = Buffer.from(qa.images.find(([path]) => path === 'evidence/1-start.png')[1], 'base64');
  const { data, info } = await sharp(frame).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [640, 360]);
  const pixel = (x, y) => [...data.subarray((y * 640 + x) * 3, (y * 640 + x) * 3 + 3)];
  assert.deepEqual(pixel(22, 129), [255, 170, 68]);
  assert.deepEqual(pixel(639, 359), [238, 34, 85]);
  assert.deepEqual(pixel(0, 20), [71, 85, 131]);
  assert.equal(requests.length, 5);
  assert.ok(requests.every(({ path }) => path === '/v1/responses'));
  assert.equal(requests[2].request.max_output_tokens, 12_288);
  for (const [index, scenarioIndex, prior, endTicks] of [[0, 0, failing, [2, 4, 6]], [1, 2, partlyFixed, [3, 9]]]) {
    const { request: wire } = requests[3 + index];
    assert.equal(wire.max_output_tokens, 32_768);
    const repair = JSON.parse(wire.input[0].content);
    const scenario = fullPlan.cases[scenarioIndex];
    const failed = JSON.parse(checkpoint.get(task, `qa_${index}`).payload);
    const outcomes = endTicks.map(() => 'playing');
    assert.equal(failed.issue, 'WRONG_OUTCOME');
    assert.deepEqual(failed.evidence.stepOutcomes, outcomes);
    assert.deepEqual(repair.candidate, prior);
    assert.deepEqual(repair.scenario, scenario);
    assert.deepEqual(repair.failure, { issue: 'WRONG_OUTCOME', scenario: scenarioIndex, instruction: endTicks.length - 1,
      observed: 'playing', expected: scenario.expect });
    assert.equal(repair.diagnosis.stage, 'capture');
    assert.equal(repair.diagnosis.tickHz, 30);
    assert.deepEqual(repair.diagnosis.timeline, scenario.steps.map((step, i) => ({ instruction: i, ...step,
      startTick: endTicks[i - 1] ?? 0, endTickExclusive: endTicks[i], observed: outcomes[i] })));
    assert.equal(repair.privateFrames, undefined);
    assert.equal(repair.diagnosis.frames, undefined);
  }
  assert.deepEqual(JSON.parse(checkpoint.get(task, 'code_2').payload).data, fixed);

  const preview = await request(`/api/v1/tasks/${task}/preview`, { headers });
  assert.equal(preview.statusCode, 200, preview.body);
  const { gameId, versionId } = preview.json();
  const published = await request(`/api/v1/games/${gameId}/publish`, { method: 'POST', payload: { versionId },
    headers: { ...headers, 'idempotency-key': task } });
  assert.equal(published.statusCode, 200, published.body);
  const bundle = `/api/v1/games/${gameId}/versions/${versionId}/bundle/`;
  const manifest = await request(`${bundle}manifest.json`);
  assert.equal(manifest.statusCode, 200, manifest.body);
  assert.ok(manifest.json().files.some(({ path, size }) => path === 'modules/track.js' && size === Buffer.byteLength(track)));
  for (const { path, code } of fixed.modules) {
    const file = await request(`${bundle}${path}`);
    assert.equal(file.statusCode, 200);
    assert.deepEqual(file.rawPayload, Buffer.from(code));
  }
  assert.equal((await request(`${bundle}qa.json`)).statusCode, 404);

  const before = objects.size;
  const rejectedTask = addTask(`${brief} Oversize fixture.`);
  assert.equal((await until(() => status.get(rejectedTask), 15_000)).error_code, 'CODE_INVALID');
  assert.equal(db.prepare('SELECT id FROM games WHERE source_task_id=?').get(rejectedTask), undefined);
  assert.equal((await request(`/api/v1/tasks/${rejectedTask}/preview`, { headers })).statusCode, 409);
  assert.equal(objects.size, before);
  assert.equal(replays.length, 3);
  assert.equal(JSON.parse(checkpoint.get(rejectedTask, 'code_2').payload).evidence.roleCode, 'ROLE_TOOL_FIELD');

  const build = await buildV2({ plan, candidate: fixed, assets: [{ id: assetId }], readAsset: sprite });
  const files = new Map(build.files).set('modules/track.js', Buffer.from(oversized.modules[1].code));
  const rejected = await replay({ files, digest: digestFor(files) }, AbortSignal.timeout(jobTimeout));
  assert.equal(rejected.error, 'QA_REQUEST_INVALID');
  assert.equal(rejected.evidence.stage, 'queue');
});

test('browser distinguishes boot errors from step errors', { timeout: 2 * jobTimeout }, async () => {
  const boot = await run('throw Error("controlled ready failure"); export function createGame() {}');
  assert.equal(boot.reply.error, 'CANDIDATE_RUNTIME');
  assert.equal(boot.reply.evidence.stage, 'ready');
  assert.equal(boot.reply.evidence.runtimePhase, 'load');
  assert.equal(boot.reply.scenario, -1);
  const step = await run(main.replace("if (held.has('ArrowRight')) x += stride;", "if (held.has('ArrowRight')) throw Error('controlled step failure');"));
  assert.equal(step.reply.error, 'CANDIDATE_RUNTIME');
  assert.equal(step.reply.evidence.stage, 'step');
  assert.equal(step.reply.evidence.runtimePhase, 'advance');
  assert.equal(step.reply.scenario, 0);
});
