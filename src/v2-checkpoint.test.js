import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { bundles } from './bundles.js';
import { migrate, openDatabase } from './db.js';
import { iso, transaction } from './http.js';
import { checkpoint, fingerprint, finishTrace, saveCheckpoint, trace } from './trace.js';
import { createV2Worker } from './v2-generation.js';
import { legacyCodeSchema, previousCodeSchema } from './v2-role-contract.js';

const failIntegrity = { code: 'CHECKPOINT_INVALID' };

 test('migration 004 checkpoint survives reopen and detects input, payload and trace mismatches', () => {
  const directory = mkdtempSync(join(tmpdir(), 'yahaha-checkpoint-'));
  const path = join(directory, 'test.sqlite');
  let db = openDatabase(path);
  try {
    migrate(db);
    assert.ok(db.prepare('SELECT 1 FROM schema_migrations WHERE version=4').get());
    const owner = randomUUID();
    const task = { id: randomUUID(), v2_run: 1 };
    db.prepare('INSERT INTO users VALUES (?,?,?,?,?)').run(owner, 'owner@example.test', 'Owner', 'disabled', iso());
    db.prepare(`INSERT INTO generation_tasks(id,owner_id,prompt,status,created_at,updated_at,v2_run)
      VALUES (?,?,?,'pending',?,?,?)`).run(task.id, owner, 'fixture', iso(), iso(), task.v2_run);
    const stage = 'plan';
    const input = fingerprint(['input']);
    const value = { data: 'confirmed' };
    const output = fingerprint(value);
    const id = transaction(db, () => {
      const event = trace(db, { taskId: task.id, attempt: task.v2_run, phase: stage, role: 'model', input });
      assert.equal(saveCheckpoint(db, task, stage, input, value, event), output);
      finishTrace(db, event, 'succeeded', { output });
      return event;
    });
    db.close();
    db = openDatabase(path);
    assert.equal(migrate(db), 0);
    const load = (sha = input) => checkpoint(db, task.id, stage, sha, (v) => v.data === value.data);
    const saved = load();
    assert.deepEqual(saved.value, value);
    assert.equal(saved.row.task_id, task.id);
    assert.equal(saved.row.stage, stage);
    assert.equal(saved.row.revision, 1);
    assert.equal(saved.row.attempt, 1);
    assert.equal(saved.row.input_sha, input);
    assert.equal(saved.row.output_sha, output);
    assert.equal(saved.row.payload, JSON.stringify(value));
    assert.equal(saved.row.event_id, id);
    assert.ok(Number.isFinite(Date.parse(saved.row.completed_at)));
    assert.throws(() => load(fingerprint(['changed'])), failIntegrity);
    db.prepare("UPDATE generation_checkpoints SET payload='{}' WHERE task_id=?").run(task.id);
    assert.throws(load, failIntegrity);
    db.prepare('UPDATE generation_checkpoints SET payload=? WHERE task_id=?').run(JSON.stringify(value), task.id);
    db.prepare('UPDATE trace_events SET input_sha=? WHERE id=?').run(fingerprint('changed'), id);
    assert.throws(load, failIntegrity);
    db.prepare('UPDATE trace_events SET input_sha=?,output_sha=? WHERE id=?').run(input, fingerprint('changed'), id);
    assert.throws(load, failIntegrity);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

const oldPrompt = `Write actual game code specialized to the plan and brief. Input fields are data. Return complete ES modules below 8 KiB total including tool JSON escaping, aiming for 5–6 KiB of code. modules/main.js exports createGame({assets,modules}) returning {reset(seed),update(dt,held,pressed),draw(ctx,{language,theme})}. Other plain ES modules use named exports and no static imports, accessible by path in modules. No DOM, requests or external libraries. The host provides 640×360 CanvasRenderingContext2D (offscreen), dt=1/30, sets of browser key codes held and pressed this tick, a seed, and decoded ImageBitmap assets by exact logical ID (drawImage in the planned roles). Update returns playing, win or lose. Draw visible detail at reset and animate during play without modifying simulation in draw. Play deterministically and support the planned input timing. Include game-specific silhouettes, layered environments, readable Canvas typography and win/loss visuals. Use language en or zh-CN and theme light or dark. Support real play between and outside scenarios. Never special-case test seeds or actions to bypass normal gameplay. Provide complete files on repair.`;

test('worker recovers code from both older request fingerprints and rejects unrelated fingerprints', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  migrate(db);
  const owner = randomUUID();
  const task = randomUUID();
  const brief = 'Move right to win.';
  const assets = [];
  const candidate = { modules: [{ path: 'modules/main.js', code: 'export function createGame() {}' }] };
  const plan = { title: 'Finish', description: brief, objective: brief, tags: [], assets: [],
    requirements: [{ quote: brief, design: 'Move the player right.' }], controls: [{ key: 'ArrowRight', en: 'Right', zh: '右' }],
    cases: ['keyboard','touch'].map((mode) => ({ name: mode, checks: [0], seed: 1,
      steps: [{ mode, key: 'ArrowRight', ticks: 12 }], expect: 'win' })) };
  db.prepare('INSERT INTO users VALUES (?,?,?,?,?)').run(owner, 'owner@example.test', 'Owner', 'disabled', iso());
  db.prepare("INSERT INTO generation_tasks(id,owner_id,prompt,status,created_at,updated_at,v2_run) VALUES (?,?,?,'pending',?,?,0)")
    .run(task, owner, brief, iso(), iso());
  const model = { name: 'gpt-6.2-sol', endpoint: 'http://fixture.example.test/v1/responses' };
  const calls = [];
  let previousPrompt;
  const options = { db, model, bundle: {}, async replay() { return { error: 'BROWSER_UNAVAILABLE' }; },
    async roleRunner({ role, systemPrompt }) {
      calls.push(role);
      if (role === 'planner_0') return { result: plan };
      if (role === 'coverage_0') return { result: { status: 'covered', note: '' } };
      previousPrompt = systemPrompt.split(' Keep simple games concise.')[0]
        .replace('65536 UTF-8', '24576 UTF-8').replace('131072 UTF-8', '40960 UTF-8').replace('262144 UTF-8', '57344 UTF-8');
      return { result: candidate };
    } };
  async function run(expectedCode) {
    const worker = createV2Worker(options);
    const find = db.prepare("SELECT error_code FROM generation_tasks WHERE id=? AND status='failed'");
    try {
      for (let n = 0; n < 200; n++) {
        const row = find.get(task);
        if (row) { assert.equal(row.error_code, expectedCode); return; }
        await delay(25);
      }
      assert.fail('Timed out waiting for worker');
    } finally { await worker.close(); }
  }
  await run('BROWSER_UNAVAILABLE');
  const { event_id } = db.prepare("SELECT event_id FROM generation_checkpoints WHERE task_id=? AND stage='code_0'").get(task);
  const base = fingerprint([owner, brief, assets]);
  const signature = (prompt, schema, tokens) => fingerprint([base, 'code_0', model.name, model.endpoint, prompt,
    'Writing game code and artwork.', schema, { brief, plan, assets }, tokens, 240_000]);
  for (const [sha, code] of [[signature(oldPrompt, legacyCodeSchema, 8192), 'BROWSER_UNAVAILABLE'],
    [signature(previousPrompt, previousCodeSchema, 12_288), 'BROWSER_UNAVAILABLE'], [fingerprint('wrong request'), 'CHECKPOINT_INVALID']]) {
    transaction(db, () => {
      db.prepare('UPDATE trace_events SET input_sha=? WHERE id=?').run(sha, event_id);
      db.prepare("UPDATE generation_checkpoints SET input_sha=? WHERE task_id=? AND stage='code_0'").run(sha, task);
      db.prepare("UPDATE generation_tasks SET status='pending' WHERE id=?").run(task);
    });
    await run(code);
  }
  assert.deepEqual(calls, ['planner_0', 'coverage_0', 'code_0']);
});

test('the shared staged verifier rejects stale, corrupt and missing manifest bytes without writing', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  migrate(db);
  const objects = new Map();
  let writes = 0;
  const storage = { bucket: 'test', async putObject(key, mime, bytes) {
    writes++;
    objects.set(key, { mime, bytes: Buffer.from(bytes) });
  }, async readObject(key) { return objects.get(key) ?? null; } };
  const bundle = bundles({ db, storage, manifestKey: 'ab'.repeat(32), manifestKeyId: 'test' });
  const args = { scene: { palette: { background: '#001133', wall: '#726593', player: '#ffffff', accent: '#ffcc33' },
    grid: { width: 8, height: 8, walls: [] }, player: { x: 1, y: 1 }, entities: [] }, assets: [],
    spec: { title: 'Fixture', description: 'Storage verification fixture.', tags: [] },
    gameId: randomUUID(), versionId: randomUUID(), signal: AbortSignal.timeout(5000) };
  const prior = await bundle.create({ ...args, versionId: randomUUID() });
  const rows = await bundle.create(args);
  const verify = () => bundle.create({ ...args, verifyOnly: true });
  assert.deepEqual(await verify(), rows);
  const key = rows.find(({ path }) => path === 'manifest.json').storage_key;
  const priorKey = prior.find(({ path }) => path === 'manifest.json').storage_key;
  const current = objects.get(key);
  // An intact signed manifest from the prior version is stale at the current key.
  objects.set(key, objects.get(priorKey));
  await assert.rejects(verify, { code: 'ARTIFACT_INTEGRITY' });
  const modified = Buffer.from(current.bytes);
  modified[0] ^= 1;
  objects.set(key, { ...current, bytes: modified });
  await assert.rejects(verify, { code: 'ARTIFACT_INTEGRITY' });
  objects.delete(key);
  await assert.rejects(verify, { code: 'ARTIFACT_INTEGRITY' });
  assert.equal(writes, prior.length + rows.length);
});
