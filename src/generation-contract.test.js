import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactSceneSchema, compileScene, plannerSchema, validatePlan } from './generation-contract.js';
import { GenerationError, infer } from './model.js';
import { validateScene } from './web/scene-contract.js';

const id = '12345678-1234-1234-1234-123456789abc';
const sprite = `assets/${id}.png`;
const palette = { background: '#001133', wall: '#726593', player: '#ffffff', accent: '#ffcc33' };
const design = { width: 8, height: 8, wallRows: 3, playerSpeed: 3, health: 2, enemySpeed: 1, palette };

test('scene compilation preserves model rules, colors and task asset slots', () => {
  const collect = { ...design, winKind: 'collect', target: 3, collectibles: 4, chasers: 1, exits: 0,
    playerAsset: '1', backgroundAsset: 'none', collectibleAsset: 'none', chaserAsset: 'none', exitAsset: 'none' };
  const collection = compileScene(collect, [sprite], 'collect');
  assert.equal(collection.issue, null);
  const { scene } = collection;
  assert.equal(validateScene(scene, [sprite], 'collect'), null);
  assert.deepEqual(scene.rules.win, { kind: 'collect', target: 3 });
  assert.equal(scene.rules.enemySpeed, 1);
  assert.equal(scene.player.sprite, sprite);
  assert.deepEqual(scene.palette, palette);
  assert.equal(scene.entities.filter(({ type }) => type === 'collectible').length, 4);
  assert.ok(scene.grid.walls.length > 0);
  const maze = compileScene({ ...design, wallRows: 1, winKind: 'reachExit', collectibles: 0, chasers: 2, exits: 1 }, [], 'reachExit');
  assert.equal(maze.issue, null);
  assert.equal(validateScene(maze.scene, [], 'reachExit'), null);
  assert.deepEqual(maze.scene.rules.win, { kind: 'reachExit' });
  assert.equal(maze.scene.entities.filter(({ type }) => type === 'exit').length, 1);
  assert.ok(maze.scene.grid.walls.length < scene.grid.walls.length);
  const survival = compileScene({ ...design, winKind: 'survive', collectibles: 0, chasers: 1, exits: 0, timeLimitSec: 20 }, [], 'survive');
  assert.equal(survival.issue, null);
  assert.equal(validateScene(survival.scene, [], 'survive'), null);
  assert.equal(survival.scene.rules.timeLimitSec, 20);
  assert.match(compileScene({ ...collect, target: 5 }, [sprite], 'collect').issue, /target/);
  assert.match(compileScene({ ...collect, playerAsset: '2' }, [sprite], 'collect').issue, /playerAsset/);
  assert.match(compileScene({ ...collect, winKind: 'reachExit' }, [sprite], 'collect').issue, /winKind/);
  assert.match(compileScene(null, [sprite], 'collect').issue, /Invalid/);
  assert.ok(!compactSceneSchema([], 'reachExit').required.includes('timeLimitSec'));
  assert.ok(compactSceneSchema([], 'survive').required.includes('timeLimitSec'));
});

test('planner validation reports safe paths, expected shapes and actual types or lengths', () => {
  const { mechanics, ...missing } = { title: 'Aurora Post', description: 'Cross the snow.', tags: ['snow'], winKind: 'reachExit',
    acceptance: 'Reach the exit.', mechanics: 'Move across an open grid to the only exit.', assetPlan: [] };
  assert.equal(validatePlan({ ...missing, mechanics }, []), null);
  assert.equal(validatePlan(missing, []), 'Invalid plan at $.mechanics: expected nonblank string (1–240 characters); got missing.');
  assert.match(validatePlan({ ...missing, mechanics: ['private narrative'] }, []), /\$\.mechanics.*string.*got array \(1 item\(s\)\)/);
  assert.match(validatePlan({ ...missing, mechanics: '🧊'.repeat(241) }, []), /\$\.mechanics.*1–240.*241 characters/);
  assert.match(validatePlan({ ...missing, mechanics: '   ' }, []), /nonblank.*got string \(3 characters\)/);
  const extra = validatePlan({ ...missing, mechanics, 'untrusted-field-name': 'private narrative' }, []);
  assert.match(extra, /at \$:.*no extra fields.*unexpected field/);
  assert.doesNotMatch(extra, /untrusted-field-name|private narrative/);
});

const endpoint = 'http://gateway.example.invalid/v1/responses';
const fixture = () => ({ endpoint, name: 'gpt-6.2-sol', getKey: () => 'simulated-without-authority' });
const call = (model, parent) => infer(model, { system: 'fixture', input: { prompt: 'A grid game' }, schema: plannerSchema([id]), tokens: 400 }, parent);

test('Responses sends a bounded non-stored request with the schema in metadata and the prompt', async (t) => {
  const model = fixture();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, endpoint);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'manual');
    assert.ok(options.headers.Authorization === `Bearer ${model.getKey()}`);
    const request = JSON.parse(options.body);
    assert.equal(request.model, model.name);
    assert.equal(request.store, false);
    assert.equal(request.stream, false);
    assert.equal(request.max_output_tokens, 400);
    assert.equal(request.text.format.type, 'json_schema');
    assert.deepEqual(request.text.format.schema.properties.assetPlan.items.properties.artifactId.enum, [id]);
    assert.ok(request.input[0].content.endsWith(`JSON Schema: ${JSON.stringify(request.text.format.schema)}`));
    return Response.json({ id: 'resp_first', status: 'completed', output: [{ type: 'reasoning' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"take":' }, { type: 'output_text', text: '3}' }] }],
      usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11 } });
  });
  assert.deepEqual(await call(model), { output: { take: 3 }, stats: {
    responseId: 'resp_first', inputTokens: 8, outputTokens: 3, totalTokens: 11,
  } });
});

test('only an unsupported format is retried and both requests share their deadline, instructions and budget', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, signal: options.signal, body: JSON.parse(options.body) });
    if (requests.length === 1) return Response.json({ error: { param: 'text.format', code: 'unsupported_parameter' } }, { status: 400 });
    return Response.json({ id: 'resp_compat', output_text: '{"take":2}' });
  });
  assert.deepEqual((await call(fixture())).output, { take: 2 });
  assert.equal(requests.length, 2);
  const [first, second] = requests;
  assert.equal(first.url, second.url);
  assert.equal(first.signal, second.signal);
  assert.equal(second.body.store, false);
  assert.equal(second.body.max_output_tokens, first.body.max_output_tokens);
  assert.equal(second.body.text, undefined);
  assert.deepEqual(second.body.input, first.body.input);
  assert.match(second.body.input[0].content, /JSON Schema/);
});

test('invalid output text gets a bounded diagnostic, and key-bearing content is rejected', async (t) => {
  const model = fixture();
  const texts = ['bad JSON with private text', 'x'.repeat(24_001), JSON.stringify({ hidden: model.getKey() })];
  let index = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ output_text: texts[index++] }));
  const malformed = await call(model);
  assert.equal(malformed.output, null);
  assert.match(malformed.outputIssue, /\$.*JSON object.*malformed JSON/);
  assert.doesNotMatch(malformed.outputIssue, /private text/);
  const oversized = await call(model);
  assert.equal(oversized.output, null);
  assert.match(oversized.outputIssue, /\$.*24000 bytes.*24001 bytes/);
  await assert.rejects(call(model), (error) => error.code === 'MODEL_FAILED' && !error.message.includes(model.getKey()));
  assert.equal(index, 3);
});

test('redirects, gateway errors, incomplete or refused output and oversized bodies fail without retries', async (t) => {
  const replies = [Response.redirect('https://different.example.invalid/'),
    Response.json({ error: { message: 'private failure' } }, { status: 401 }),
    Response.json({ error: { message: 'private failure' } }, { status: 429 }),
    Response.json({ error: { message: 'private failure' } }, { status: 400 }),
    Response.json({ status: 'incomplete', output_text: '{}' }),
    Response.json({ output_text: '{}', output: [{ type: 'message', content: [{ type: 'refusal' }] }] }),
    new Response(' '.repeat(130 * 1024))];
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => replies[requests++]);
  for (const [index, message] of [/redirect/, /denied/, /request limit/, /rejected/, /complete/, /declined/, /size limit/].entries()) {
    await assert.rejects(call(fixture()), (error) => error instanceof GenerationError &&
      error.code === 'MODEL_FAILED' && message.test(error.message) && !error.message.includes('private'));
    assert.equal(requests, index + 1);
  }
  const reason = new Error('parent cancellation');
  await assert.rejects(call(fixture(), AbortSignal.abort(reason)), (error) => error === reason);
  assert.equal(requests, replies.length);
});
