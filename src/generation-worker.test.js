import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import sharp from 'sharp';
import { bundles } from './bundles.js';
import { migrate, openDatabase } from './db.js';
import { compileScene, validatePlan } from './generation-contract.js';
import { createWorker } from './generation.js';
import { sha256 } from './http.js';

const mint = '12345678-1234-1234-1234-123456789abc';
const pearl = '22345678-1234-1234-1234-123456789abc';
const sprite = (id) => `assets/${id}.png`;
const plan = { title: 'Pearl Dive', description: 'Gather pearls.', tags: ['sea'], winKind: 'collect',
  mechanics: 'Collect three pearls.', acceptance: 'Collect three pearls to win.', assetPlan: [{ artifactId: mint, role: 'player' }] };
const design = { winKind: 'collect', target: 3, width: 8, height: 8, wallRows: 0,
  collectibles: 3, chasers: 0, exits: 0, playerSpeed: 3, health: 2, enemySpeed: 1,
  palette: { background: '#001133', wall: '#726593', player: '#ffffff', accent: '#ffcc33' } };
const noSlots = { playerAsset: 'none', backgroundAsset: 'none', collectibleAsset: 'none', chaserAsset: 'none', exitAsset: 'none' };

test('planner assets reserve their roles and direct design fills remaining roles', () => {
  const compile = (slots, assignments = plan.assetPlan) =>
    compileScene({ ...design, ...noSlots, ...slots }, [sprite(mint), sprite(pearl)], 'collect', assignments);
  const { scene, issue } = compile({ playerAsset: '2', backgroundAsset: '1', collectibleAsset: '2' });
  assert.equal(issue, null);
  assert.equal(scene.player.sprite, sprite(mint));
  assert.equal(scene.backgroundSprite, undefined);
  assert.equal(scene.entities.length, 3);
  assert.ok(scene.entities.every((entity) => entity.sprite === sprite(pearl)));
  assert.match(compile({ playerAsset: '2' }).issue, /Every selected upload/);
  assert.match(compile({ chaserAsset: '2' }).issue, /Every selected upload/);
  assert.match(compile({ backgroundAsset: '2', collectibleAsset: '2' }).issue, /more than one role/);
  assert.match(compile({ collectibleAsset: '2' }, [{ artifactId: mint, role: 'chaser' }]).issue, /chaser.*no chaser/i);
  assert.match(compile({ backgroundAsset: '3', collectibleAsset: '2' }).issue, /backgroundAsset/);
  const plannedGroup = compile({ backgroundAsset: '2' }, [{ artifactId: mint, role: 'collectible' }]);
  assert.equal(plannedGroup.issue, null);
  assert.equal(plannedGroup.scene.backgroundSprite, sprite(pearl));
  assert.ok(plannedGroup.scene.entities.every((entity) => entity.sprite === sprite(mint)));
});

test('planner rejects duplicate roles or uploads, generic entities and unknown artifact assignments', () => {
  const issue = (...assetPlan) => validatePlan({ ...plan, assetPlan }, [mint, pearl]);
  assert.equal(issue(...plan.assetPlan), null);
  assert.match(issue(...plan.assetPlan, { artifactId: pearl, role: 'player' }), /same player role/);
  assert.match(issue(...plan.assetPlan, { artifactId: mint, role: 'background' }), /more than one role/);
  assert.match(issue({ artifactId: mint, role: 'entity' }), /assetPlan\[0\]\.role/);
  assert.match(issue({ artifactId: '32345678-1234-1234-1234-123456789abc', role: 'background' }), /selected upload/);
});

test('worker persists response evidence, binds PNG bytes and bounds both validation retries', async (t) => {
  const db = openDatabase(':memory:');
  migrate(db);
  const now = new Date().toISOString();
  const model = { endpoint: 'http://gateway.example.invalid/v1/responses', name: 'gpt-6.2-sol', getKey: () => 'simulated-without-authority' };
  const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#4f8a72' } }).png().toBuffer();
  const objects = new Map([['fixture.png', bytes]]);
  const storage = { bucket: 'test', async readObject(key) { return objects.has(key) ? { bytes: objects.get(key) } : null; },
    async putObject(key, _mime, body) { objects.set(key, body); } };
  const bundle = bundles({ db, storage, manifestKey: Buffer.alloc(32).toString('hex'), manifestKeyId: 'test' });
  const worker = createWorker({ db, model, bundle });
  t.after(async () => { await worker.close(); db.close(); });
  db.prepare('INSERT INTO users(id,email,display_name,password_hash,created_at) VALUES (?,?,?,?,?)')
    .run('owner', 'owner@example.test', 'Owner', 'fixture', now);
  db.prepare(`INSERT INTO artifacts(id,owner_id,kind,status,bucket,storage_key,original_mime,original_size,original_sha256,
    mime_type,size,sha256,width,height,created_at,expires_at) VALUES (?,'owner','upload','ready','test','fixture.png',
    'image/png',?,?,'image/png',?,?,8,8,?,?)`).run(mint, bytes.length, sha256(bytes), bytes.length, sha256(bytes), now, now);
  const addTask = db.prepare("INSERT INTO generation_tasks(id,owner_id,prompt,status,created_at,updated_at) VALUES (?,'owner',?,'pending',?,?)");
  const addAsset = db.prepare('INSERT INTO task_assets VALUES (?,?,?,?)');
  const collectPrompt = 'Collect three pearls to win. Use my mint image as the player sprite.';
  const mazePrompt = 'A violet garden maze. Guide a fox to a single exit to win. Add a slow pursuing chaser.';
  const missingChaserPrompt = 'Collect three pearls to win. Use my mint image as the chaser sprite.';
  const auroraPrompt = 'Aurora Post: steer the uploaded blue-and-orange postal bird across an open snowy grid to the single amber lighthouse exit. Reaching that exit wins. No enemies, collectibles, walls or countdown. Use my PNG for the moving player.';
  const invalidPrompt = 'Cross a quiet grid to reach a single exit.';
  addTask.run('collect', collectPrompt, now, now);
  addAsset.run('collect', mint, 'owner', 'Player sprite');
  const mazePlan = { ...plan, winKind: 'reachExit', mechanics: 'Maze with a single exit and a slow pursuing chaser.',
    acceptance: 'Reach the only exit while avoiding the slow chaser.', assetPlan: [] };
  const { target, ...mazeDesign } = { ...design, winKind: 'reachExit', wallRows: 2, collectibles: 0, chasers: 1, exits: 1 };
  const missingChaserPlan = { ...plan, assetPlan: [{ artifactId: mint, role: 'chaser' }] };
  const auroraPlan = { ...plan, title: 'Aurora Post', description: 'Fly across the snow to the amber lighthouse.', tags: ['snow'],
    winKind: 'reachExit', mechanics: 'Steer the postal bird across open snow with no foes, pickups, walls or timer.',
    acceptance: 'Reach the single amber lighthouse exit to win.' };
  const auroraDesign = { ...mazeDesign, ...noSlots, wallRows: 0, chasers: 0,
    palette: { ...design.palette, background: '#edf8ff', accent: '#ffbf00' } };
  const privateText = 'untrusted planner narrative';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, model.endpoint);
    const request = JSON.parse(options.body);
    const input = JSON.parse(request.input[1].content);
    const system = request.input[0].content;
    const schema = request.text.format.schema;
    assert.ok(system.endsWith(`JSON Schema: ${JSON.stringify(schema)}`));
    const planning = Object.hasOwn(schema.properties, 'assetPlan');
    calls.push({ input, planning, system, responseId: `resp_${calls.length + 1}` });
    let output;
    if (input.prompt === auroraPrompt) {
      output = planning ? (input.feedback ? auroraPlan : { ...auroraPlan, mechanics: [privateText] }) : auroraDesign;
    } else if (input.prompt === invalidPrompt) {
      assert.ok(planning);
      output = { ...auroraPlan, assetPlan: [], mechanics: input.feedback ? 'x'.repeat(241) : undefined };
    } else if (input.prompt === mazePrompt) output = planning ? mazePlan : input.issue ? mazeDesign : { ...mazeDesign, exits: 0 };
    else if (!planning) output = { ...design, ...noSlots };
    else output = input.prompt === missingChaserPrompt ? missingChaserPlan : plan;
    return Response.json({ id: calls.at(-1).responseId, output_text: JSON.stringify(output), usage: { output_tokens: 3 } });
  });
  async function finished(id) {
    const find = db.prepare('SELECT status,error_code,error_message FROM generation_tasks WHERE id=?');
    for (let attempt = 0; attempt < 200; attempt++) {
      const task = find.get(id);
      if (task.status === 'failed' || task.status === 'succeeded') return task;
      await sleep(25);
    }
    return find.get(id);
  }
  const collect = await finished('collect');
  assert.equal(collect.status, 'succeeded', collect.error_message);
  const { input_json: validatorInput } = db.prepare("SELECT input_json FROM agent_steps WHERE task_id='collect' AND role='validator'").get();
  const { scene } = JSON.parse(validatorInput);
  assert.equal(scene.player.sprite, sprite(mint));
  assert.deepEqual(scene.rules.win, { kind: 'collect', target: 3 });
  assert.equal(scene.entities.length, 3);
  const { storage_key: manifestKey } = db.prepare("SELECT storage_key FROM bundle_artifacts WHERE path='manifest.json'").get();
  const manifest = JSON.parse(objects.get(manifestKey));
  const expectedPng = { path: sprite(mint), mimeType: 'image/png', size: bytes.length, sha256: sha256(bytes) };
  assert.deepEqual(manifest.files.filter(({ path }) => path.startsWith('assets/') && path !== manifest.cover), [expectedPng]);
  const { value } = await bundle.manifest(manifest.gameId, manifest.versionId);
  assert.deepEqual(await bundle.file(value.versionId, expectedPng), bytes);
  assert.deepEqual(JSON.parse(await bundle.file(value.versionId, value.files.find(({ path }) => path === 'scene.json'))), scene);
  assert.deepEqual(calls[0].input.assets, [{ id: mint, usage: 'Player sprite', width: 8, height: 8 }]);
  const evidence = db.prepare("SELECT output_json FROM agent_steps WHERE task_id='collect' AND role IN ('planner','generator') ORDER BY seq").all();
  assert.deepEqual(evidence.map(({ output_json }) => JSON.parse(output_json).stats.responseId), ['resp_1', 'resp_2']);

  addTask.run('maze', mazePrompt, now, now);
  const maze = await finished('maze');
  assert.equal(maze.status, 'succeeded', maze.error_message);
  const [mazePlanner, mazeGenerator, mazeRepair] = calls.filter(({ input }) => input.prompt === mazePrompt);
  assert.equal(mazePlanner.planning, true);
  assert.deepEqual(mazeGenerator.input.spec, mazePlan);
  assert.match(mazeRepair.input.issue, /exits/);

  addTask.run('missing-chaser', missingChaserPrompt, now, now);
  addAsset.run('missing-chaser', mint, 'owner', 'Chaser sprite');
  const failed = await finished('missing-chaser');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error_code, 'BUNDLE_INVALID');
  assert.match(failed.error_message, /planned chaser sprite has no chaser/i);
  const steps = db.prepare('SELECT role,status,error_code,summary,output_json FROM agent_steps WHERE task_id=? ORDER BY seq');
  assert.deepEqual(steps.all('missing-chaser').map(({ role, status }) => [role, status]), [
    ['planner', 'succeeded'], ['generator', 'succeeded'], ['validator', 'failed'], ['repair', 'succeeded'], ['validator', 'failed'],
  ]);
  const gameCount = db.prepare('SELECT count(*) AS n FROM games WHERE source_task_id=?');
  assert.equal(gameCount.get('missing-chaser').n, 0);

  addTask.run('aurora', auroraPrompt, now, now);
  addAsset.run('aurora', mint, 'owner', 'Moving postal bird player sprite');
  const aurora = await finished('aurora');
  assert.equal(aurora.status, 'succeeded', aurora.error_message);
  const auroraCalls = calls.filter(({ input }) => input.prompt === auroraPrompt);
  assert.deepEqual(auroraCalls.map(({ planning }) => planning), [true, true, false]);
  const [first, retry, build] = auroraCalls;
  const { feedback, ...repeatedInput } = retry.input;
  assert.deepEqual(repeatedInput, first.input);
  assert.match(feedback, /\$\.mechanics.*nonblank string.*240 characters.*array \(1 item\(s\)\)/);
  assert.doesNotMatch(JSON.stringify(retry.input), new RegExp(privateText));
  assert.match(first.system, /mechanics up to 240/);
  assert.match(retry.system, /Rebuild the complete plan/);
  assert.match(build.system, /untimed games omit timeLimitSec/);
  assert.deepEqual(build.input.spec, auroraPlan);
  const auroraSteps = steps.all('aurora');
  assert.deepEqual(auroraSteps.map(({ role, status, error_code }) => [role, status, error_code]), [
    ['planner', 'failed', 'SPEC_INVALID'], ['planner', 'succeeded', null], ['generator', 'succeeded', null],
    ['validator', 'succeeded', null], ['artifact', 'succeeded', null],
  ]);
  assert.equal(auroraSteps[0].summary, feedback);
  assert.deepEqual(JSON.parse(auroraSteps[0].output_json), {
    issue: feedback, stats: { responseId: first.responseId, inputTokens: null, outputTokens: 3, totalTokens: null },
  });
  const auroraScene = JSON.parse(db.prepare(`SELECT input_json FROM agent_steps WHERE task_id='aurora' AND role='validator'`).get().input_json).scene;
  assert.deepEqual(auroraScene.rules.win, { kind: 'reachExit' });
  assert.equal(Object.hasOwn(auroraScene.rules, 'timeLimitSec'), false);
  assert.deepEqual(auroraScene.grid.walls, []);
  assert.deepEqual(auroraScene.entities.map(({ type }) => type), ['exit']);
  assert.equal(auroraScene.palette.accent, '#ffbf00');
  assert.equal(auroraScene.player.sprite, sprite(mint));

  addTask.run('bad-plan', invalidPrompt, now, now);
  const badPlan = await finished('bad-plan');
  assert.equal(badPlan.status, 'failed');
  assert.equal(badPlan.error_code, 'SPEC_INVALID');
  assert.match(badPlan.error_message, /\$\.mechanics.*240 characters.*241 characters/);
  const invalidCalls = calls.filter(({ input }) => input.prompt === invalidPrompt);
  assert.deepEqual(invalidCalls.map(({ planning }) => planning), [true, true]);
  assert.match(invalidCalls[1].input.feedback, /\$\.mechanics.*got missing/);
  assert.deepEqual(steps.all('bad-plan').map(({ role, status, error_code }) => [role, status, error_code]), [
    ['planner', 'failed', 'SPEC_INVALID'], ['planner', 'failed', 'SPEC_INVALID'],
  ]);
  assert.equal(gameCount.get('bad-plan').n, 0);
});
