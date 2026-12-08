import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { once } from 'node:events';
import { coverageSchema, validCoverage } from './create-planning.js';
import { perceptionContract, publicObservationInput } from './create-perception.js';
import { runPiRole } from './pi-role-session.js';
import { responseByteLimit } from './pi-role-stream.js';
import { buildV2 } from './v2-artifact.js';
import { codeSchema, plannerIssues, plannerSchema, roleBudgets, roleIO, roleRecordBytes } from './v2-role-contract.js';
import { candidateValid, planPath, sourceLimits, v2Limits } from './web/v2-contract.js';

const parameters = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] };
const record = (type, fields) => `data: ${JSON.stringify({ type, ...fields })}\n\n`;
const offered = { type: 'function_call', id: 'fc_mock', call_id: 'call_mock', name: 'submit_result' };
const usage = (outputTokens) => ({ input_tokens: 50, output_tokens: outputTokens, total_tokens: 50 + outputTokens });
const complete = (output, outputTokens = 2300) => record('response.completed', { response: { status: 'completed', output, usage: usage(outputTokens) } });

async function fixture(t, reply) {
  const dir = await mkdtemp(join(tmpdir(), 'yahaha-role-test-'));
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    reply(res, requests.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await rm(dir, { recursive: true, force: true });
  });
  const config = { companyModel: { endpoint: `http://127.0.0.1:${server.address().port}/v1/responses`, name: 'gpt-6.2-sol',
    getKey: () => 'synthetic-test-key' }, taskDir: dir, role: 'planner_0', systemPrompt: 'Plan a controlled game.', input: { brief: 'test' },
    tool: { name: 'submit_result', description: 'submit the result', parameters, validate: (value) => typeof value?.text === 'string' },
    maxTokens: 2300, timeoutMs: 5000 };
  return { run: (options) => runPiRole({ ...config, ...options }), requests, dir };
}

function finish(res, args, outputTokens = 2300) {
  const item = { ...offered, arguments: args };
  res.write(record('response.output_item.done', { item }));
  res.end(complete([item], outputTokens));
}

const codeTool = { name: 'submit_result', description: 'Submit the game files', parameters: codeSchema, validate: candidateValid };
const codeOptions = { tool: codeTool, maxTokens: roleBudgets.code.maxTokens, timeoutMs: 30_000 };

test('a full-budget one-turn Pi tool succeeds after more than 1024 SSE deltas and reloads old metrics', async (t) => {
  const value = { text: 'ok'.repeat(750) };
  const args = JSON.stringify(value);
  const { run, requests, dir } = await fixture(t, (res) => {
    res.write(record('response.output_item.added', { item: offered }));
    for (const delta of args) res.write(record('response.function_call_arguments.delta', { delta }));
    finish(res, args);
  });
  const { result, metrics } = await run();
  assert.deepEqual(result, value);
  assert.equal(metrics.deltas, args.length);
  assert.ok(metrics.events < 32);
  assert.equal(metrics.requests, 1);
  assert.equal(metrics.turns, 1);
  assert.equal(metrics.toolStarts, 1);
  assert.equal(metrics.toolEnds, 1);
  assert.equal(metrics.toolExecutions, 1);
  assert.equal(metrics.usage.output, 2300);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].max_output_tokens, 2300);
  assert.equal(requests[0].parallel_tool_calls, false);
  const path = join(dir, 'role-planner_0.json');
  const previous = JSON.parse(await readFile(path, 'utf8'));
  // This format predates both the response byte budget and the usage presence mask.
  delete previous.metrics.responseByteBudget;
  delete previous.metrics.usageKnown;
  await writeFile(path, JSON.stringify(previous));
  const loaded = await run();
  assert.equal(loaded.resumed, true);
  assert.deepEqual(loaded.result, value);
  assert.deepEqual(loaded.metrics, { ...previous.metrics, responseByteBudget: 4 * 1024 * 1024 });
  assert.equal(requests.length, 1);
});

test('long planner repairs survive streamed arguments, receipts, downstream context and the QA plan limit', async (t) => {
  const cap = 24 * 1024;
  const assets = Array.from({ length: 3 }, (_, i) => ({ id: `12345678-1234-1234-1234-123456789ab${i}`,
    usage: `Image ${i} ${'景'.repeat(100)}`, width: 640, height: 360, sha256: 'a'.repeat(64) }));
  const assetIds = assets.map(({ id }) => id);
  const requirements = Array.from({ length: 18 }, (_, i) => ({ quote: `${i}${'景'.repeat(79)}`, design: '场'.repeat(200) }));
  const brief = `${requirements.map(({ quote }) => quote).join('\n')}\nRevision: ${'\u0001'.repeat(1400)}.`;
  const plan = { title: 'Railway', description: '铁路'.repeat(120), objective: '终点'.repeat(100), tags: [],
    requirements, assets: assetIds.map((id) => ({ id, purpose: '装饰'.repeat(60) })),
    controls: [{ key: 'ArrowRight', en: 'Move right', zh: '右' }],
    cases: Array.from({ length: 10 }, (_, i) => ({ name: `Replay ${i}`, seed: i, expect: 'win',
      checks: requirements.map((_, index) => index), steps: Array.from({ length: 10 }, (_, j) => ({
        key: j % 2 ? 'ArrowRight' : '', mode: j % 2 ? 'touch' : 'wait', ticks: 10,
      })) })) };
  const schema = plannerSchema(assetIds);
  assert.deepEqual(plannerIssues(plan, brief, assetIds, schema), []);
  const serialized = JSON.stringify(plan);
  const planBytes = Buffer.byteLength(serialized);
  assert.ok(planBytes > 16 * 1024 && planBytes < cap);
  const args = serialized + ' '.repeat(cap - planBytes);
  const missing = { requirement: 'Use each image in its assigned role.', repair: 'Show each of the three images in checked frames.' };
  const review = { status: 'missing', missing: [missing] };
  const sources = [...assetIds.map((artifactId) => ({ source: artifactId, kind: 'render', artifactId })),
    ...[1, 2, 3].map((order) => ({ source: `private-fixture-id:${order}`, kind: 'footage', atMs: order * 100, order }))];
  const privateCue = 'Synthetic private rule for this fixture only.';
  const perception = { visual: sources.map(({ source }) => ({ source, observations: Array(3).fill('观'.repeat(88)) })),
    rules: [privateCue, ...Array(7).fill('规'.repeat(96))] };
  assert.ok(perceptionContract(sources, {}).validate(perception));
  const context = { brief, assets, observations: publicObservationInput(perception, sources) };
  const coverageInput = { ...context, plan };
  const nextInput = { ...context, previousDraft: plan, feedback: { missingItems: review.missing } };
  assert.ok(Buffer.byteLength(JSON.stringify(coverageInput)) > 40 * 1024);
  const { run, requests, dir } = await fixture(t, (res, n) => {
    if (n === 1) {
      let batch = '';
      for (const delta of args) {
        batch += record('response.function_call_arguments.delta', { item_id: 'f'.repeat(240), output_index: 0, sequence_number: 123456, delta });
        if (batch.length >= 64 * 1024) { res.write(batch); batch = ''; }
      }
      res.write(batch);
    }
    const reply = [args, JSON.stringify(review), serialized, `${args} `, JSON.stringify({ ...plan, title: privateCue })][n - 1];
    finish(res, reply, n === 2 ? 400 : 2300);
  });
  const options = { ...roleBudgets.planner, timeoutMs: 30_000, role: 'planner_0', input: context,
    tool: { name: 'submit_result', description: 'Submit plan', parameters: schema,
      validate: (value) => plannerIssues(value, brief, assetIds, schema).length === 0 } };
  const first = await run(options);
  assert.deepEqual(first.result, plan);
  assert.equal(first.metrics.argumentBytes, cap);
  assert.equal(first.metrics.argumentDeltaBytes, cap);
  assert.ok(first.metrics.responseBytes > 4 * 1024 * 1024);
  assert.equal(first.metrics.toolValueBytes, planBytes);
  const receipt = await readFile(join(dir, 'role-planner_0.json'));
  assert.ok(receipt.length > planBytes && receipt.length <= roleRecordBytes('planner_0'));
  assert.equal(roleRecordBytes('planner_0'), cap + 16 * 1024);
  assert.equal((await run(options)).resumed, true);
  assert.equal(requests.length, 1);
  assert.deepEqual((await run({ ...options, ...roleBudgets.coverage, role: 'coverage_0', input: coverageInput,
    tool: { ...options.tool, parameters: coverageSchema, validate: validCoverage } })).result, review);
  const repaired = await run({ ...options, role: 'planner_1', input: nextInput });
  assert.deepEqual(repaired.result, plan);
  assert.deepEqual(JSON.parse(requests[1].input[0].content), coverageInput);
  assert.deepEqual(JSON.parse(requests[2].input[0].content), nextInput);
  assert.doesNotMatch(requests[2].input[0].content, /private-fixture-id/);
  const { files } = await buildV2({ plan: repaired.result, candidate: { modules: [{ path: 'modules/main.js', code: 'export const fixture = true;' }] },
    assets, readAsset: async () => Buffer.alloc(0) });
  assert.equal(files.get(planPath).length, planBytes);
  assert.ok(files.get(planPath).length <= v2Limits.data);
  await assert.rejects(run({ ...options, role: 'planner_2', input: nextInput }), (error) => error.code === 'ROLE_ARGUMENT_BYTES' &&
    error.metrics.argumentBytes === cap + 1 && error.metrics.upstreamTerminal === 1);
  await assert.rejects(run({ ...options, role: 'planner_3', input: nextInput }), (error) => error.code === 'ROLE_TOOL_FIELD' &&
    error.metrics.toolStarts === 0 && error.metrics.upstreamTerminal === 1);
});

test('Pi stores, resumes, and sends useful larger source to repair without clipping it', async (t) => {
  const main = `export function createGame({ assets, modules }) {
    let x;
    return {
      reset(seed) { x = seed; },
      update(dt, held) { if (held.has('ArrowRight')) x += dt * 60; return x >= 9 ? 'win' : 'playing'; },
      draw(ctx) {
        modules['modules/field.js'].paint(ctx);
        modules['modules/sky.js'].paint(ctx);
        ctx.drawImage(assets.player, x, 12, 16, 16);
      },
    };
  }`;
  const markCount = 1800;
  const art = (offset) => `const marks = ${JSON.stringify(Array.from({ length: markCount }, (_, i) => [
    (offset + i * 31) % 640, (offset + i * 7) % 360, i % 3 ? '星' : '🌿',
  ]))};\nexport function paint(ctx) { for (const [x,y,glyph] of marks) ctx.fillText(glyph, x, y); }`;
  const value = { modules: [{ path: 'modules/main.js', code: main }, { path: 'modules/field.js', code: art(11) },
    { path: 'modules/sky.js', code: art(89) }] };
  const args = JSON.stringify(value);
  assert.ok(value.modules.reduce((size, { code }) => size + Buffer.byteLength(code), 0) > 40 * 1024);
  const { run, requests } = await fixture(t, (res) => {
    const item = { ...offered, status: 'completed', arguments: args };
    const cut = args.indexOf('🌿') + 1;
    for (const delta of [args.slice(0, cut), args.slice(cut)]) res.write(record('response.function_call_arguments.delta', { delta }));
    res.end(complete([item], 6000).trimEnd());
  });
  const options = { ...codeOptions, role: 'code_0' };
  const { result, metrics } = await run(options);
  assert.deepEqual(result, value);
  assert.equal(metrics.argumentBytes, Buffer.byteLength(args));
  assert.equal(metrics.argumentDeltaBytes, metrics.argumentBytes);
  assert.equal(metrics.toolValueBytes, metrics.argumentBytes);
  assert.equal(metrics.upstreamTerminal, 1);
  assert.equal(metrics.terminalAtEOF, 1);
  assert.equal(metrics.toolExecutions, 1);
  const loaded = await run(options);
  assert.equal(loaded.resumed, true);
  assert.equal(requests.length, 1);
  const repairInput = { candidate: loaded.result, failure: { issue: 'WRONG_OUTCOME' } };
  await run({ ...options, role: 'code_1', input: repairInput });
  assert.deepEqual(JSON.parse(requests[1].input[0].content), repairInput);
  const modules = Object.fromEntries(await Promise.all(result.modules.map(async ({ path, code }) =>
    [path, await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)])));
  const player = {};
  const game = modules['modules/main.js'].createGame({ assets: { player }, modules });
  game.reset(5);
  const held = new Set(['ArrowRight']);
  assert.equal(game.update(1 / 30, held), 'playing');
  assert.equal(game.update(1 / 30, held), 'win');
  let marks = 0;
  game.draw({ fillText() { marks++; }, drawImage: (...params) => assert.deepEqual(params, [player, 9, 12, 16, 16]) });
  assert.equal(marks, markCount * 2);
});

const source = (bytes) => `/*${'界'.repeat(Math.floor((bytes - 4) / 3))}${'a'.repeat((bytes - 4) % 3)}*/`;
const moduleAt = (name, code) => ({ path: `modules/${name}.js`, code });

test('code roles accept exact source and escaped JSON ceilings through Pi and bounded SSE', async (t) => {
  assert.deepEqual(sourceLimits, { modules: 5, moduleBytes: 65536, totalBytes: 131072 });
  const value = { modules: ['main', 'world'].map((name) => moduleAt(name, `/*${'"'.repeat(65_532)}*/`)) };
  const cap = 256 * 1024;
  const extra = Buffer.byteLength(JSON.stringify(value)) - cap;
  assert.ok(extra > 4);
  value.modules[0].code = `/*界${'a'.repeat(extra - 3)}${'"'.repeat(65_532 - extra)}*/`;
  assert.equal(value.modules.reduce((size, { code }) => size + Buffer.byteLength(code), 0), 128 * 1024);
  const args = JSON.stringify(value);
  assert.equal(Buffer.byteLength(args), cap);
  const deltaRecord = (delta) => record('response.function_call_arguments.delta', { item_id: 'fc_mock', output_index: 0,
    sequence_number: 123456, delta });
  const { run, requests } = await fixture(t, (res, n) => {
    if (n === 1) {
      let batch = '';
      for (const delta of args) {
        batch += deltaRecord(delta);
        if (batch.length >= 64 * 1024) { res.write(batch); batch = ''; }
      }
      res.write(batch);
    }
    finish(res, n === 3 ? `${args} ` : args, 18_372);
  });
  const generated = await run({ ...codeOptions, role: 'code_0' });
  assert.deepEqual(generated.result, value);
  assert.equal(generated.metrics.argumentDeltaBytes, cap);
  assert.equal(generated.metrics.toolValueBytes, cap);
  assert.equal(generated.metrics.usage.output, 18_372);
  assert.equal(requests[0].max_output_tokens, 32_768);
  assert.ok(generated.metrics.responseBytes > 4 * 1024 * 1024);
  assert.equal(generated.metrics.responseByteBudget, 64 * 1024 * 1024);
  const loaded = await run({ ...codeOptions, role: 'code_0' });
  assert.equal(loaded.resumed, true);
  const input = { candidate: loaded.result, note: '' };
  input.note = '"'.repeat(Math.floor((512 * 1024 - Buffer.byteLength(JSON.stringify(input))) / 2));
  if (Buffer.byteLength(JSON.stringify(input)) < 512 * 1024) input.note += 'x';
  const repaired = await run({ ...codeOptions, role: 'code_1', input });
  assert.equal(repaired.metrics.inputBytes, 512 * 1024);
  assert.deepEqual(JSON.parse(requests[1].input[0].content), input);
  await assert.rejects(run({ ...codeOptions, role: 'code_2' }), (error) => error.code === 'ROLE_ARGUMENT_BYTES' &&
    error.metrics.argumentBytes === cap + 1 && error.metrics.upstreamTerminal === 1 && error.metrics.usage.output === 18_372);
  await assert.rejects(run({ ...codeOptions, role: 'code_3', input: { ...input, note: `${input.note}x` } }),
    (error) => error.code === 'ROLE_INPUT' && error.metrics.requests === 0);
});

test('code roles reject per-module, aggregate and count overflow before accepting a tool result', async (t) => {
  const full = source(sourceLimits.moduleBytes);
  const cases = [
    { modules: [moduleAt('main', `${full};`)] },
    { modules: [moduleAt('main', full), moduleAt('world', source(sourceLimits.moduleBytes - 9)), moduleAt('art', 'let n = 1;')] },
    { modules: ['main','world','art','ui','sky','field'].map((name) => moduleAt(name, 'let n = 1;')) },
  ];
  assert.equal(Buffer.byteLength(cases[0].modules[0].code), 64 * 1024 + 1);
  assert.equal(cases[1].modules.reduce((size, { code }) => size + Buffer.byteLength(code), 0), 128 * 1024 + 1);
  assert.equal(cases[2].modules.length, 6);
  const { run } = await fixture(t, (res, n) => finish(res, JSON.stringify(cases[n - 1])));
  for (const n of cases.keys()) {
    await assert.rejects(run({ ...codeOptions, role: `code_${n}` }), (error) => error.code === 'ROLE_TOOL_FIELD' &&
      error.metrics.upstreamTerminal === 1 && error.metrics.toolExecutions === 1 && error.metrics.toolErrors === 1);
  }
});

test('delta bytes are capped independently of the final tool object', async (t) => {
  const { run } = await fixture(t, (res) => {
    res.write(record('response.function_call_arguments.delta', { delta: 'x'.repeat(roleIO('code_0').argumentBytes + 1) }));
    finish(res, JSON.stringify({ modules: [moduleAt('main', 'export const color = "cyan";')] }));
  });
  await assert.rejects(run({ ...codeOptions, role: 'code_2' }), (error) => error.code === 'ROLE_ARGUMENT_BYTES' &&
    error.metrics.upstreamTerminal === 1 && error.metrics.toolStarts === 0 && error.metrics.argumentBytes < error.metrics.argumentDeltaBytes);
});

for (const [name, code, reply, terminal = 0] of [
  ['second tool', 'ROLE_LIMIT', (res) => res.end(record('response.output_item.added', { item: offered }).repeat(2))],
  ['structural event flood', 'ROLE_LIMIT', (res) => res.end(record('response.in_progress', {}).repeat(65))],
  ['reported excess tokens', 'ROLE_LIMIT', (res) => finish(res, '{"text":"ok"}', 2301), 1],
  ['argument bytes', 'ROLE_ARGUMENT_BYTES', (res) => finish(res, JSON.stringify({ text: '界'.repeat(8192) })), 1],
  ['wire bytes', 'ROLE_RESPONSE_BYTES', (res) => res.end(':x\n'.repeat(Math.ceil(responseByteLimit / 3) + 1))],
  ['malformed wire JSON', 'ROLE_WIRE_JSON', (res) => res.end('data: {"private marker"\n\n')],
  ['invalid wire field', 'ROLE_WIRE_FIELD', (res) => res.end(record('response.function_call_arguments.delta', { delta: 10 }))],
  ['malformed arguments JSON', 'ROLE_ARGUMENT_JSON', (res) => finish(res, '{"text":'), 1],
  ['stream cut after partial arguments', 'ROLE_STREAM_CUT', (res) => res.end(record('response.function_call_arguments.delta', { delta: '{' }).trimEnd())],
  ['tool done without terminal response', 'ROLE_STREAM_CUT', (res) => res.end(record('response.output_item.done', { item: { ...offered, arguments: '{"text":"valid"}' } }))],
  ['terminal with incomplete tool', 'ROLE_TOOL_UNFINISHED', (res) => res.end(complete([{ ...offered, status: 'in_progress', arguments: '{"text":"ok"}' }]).slice(0, -1)), 1],
  ['incomplete response', 'ROLE_UPSTREAM_INCOMPLETE', (res) => res.end(record('response.incomplete', { response: { status: 'incomplete', usage: usage(400) } })), 2],
  ['failed response', 'ROLE_UPSTREAM_FAILED', (res) => res.end(record('response.failed', { response: { status: 'failed', usage: usage(400) } })), 3],
]) {
  test(`Pi role rejects ${name} before tool execution`, async (t) => {
    const { run, requests } = await fixture(t, reply);
    await assert.rejects(run(), (error) => error.code === code && error.message === code && error.metrics.httpStatus === 200 &&
      error.metrics.requests === 1 && error.metrics.upstreamTerminal === terminal && error.metrics.toolStarts === 0);
    assert.equal(requests.length, 1);
  });
}

test('Pi bounds result serialization separately from review wire bytes', async (t) => {
  const { run } = await fixture(t, (res) => finish(res, JSON.stringify({ text: '界'.repeat(700) })));
  await assert.rejects(run({ role: 'coverage_0' }), (error) => error.code === 'ROLE_RESULT_BYTES' &&
    error.metrics.upstreamTerminal === 1 && error.metrics.toolExecutions === 1 && error.metrics.toolValueBytes > roleIO('coverage_0').resultBytes);
});

test('Pi role records metrics on configuration failure and timeout', async (t) => {
  const { run, requests } = await fixture(t, (res) => res.write(record('response.in_progress', {})));
  await assert.rejects(run({ timeoutMs: 0 }), (error) => error.code === 'ROLE_CONFIG' && error.metrics.requests === 0);
  await assert.rejects(run({ ...codeOptions, role: 'code_0', maxTokens: 32_769 }), { code: 'ROLE_CONFIG' });
  await assert.rejects(run({ timeoutMs: 1000 }), (error) => error.code === 'ROLE_TIMEOUT' && error.metrics.requests === 1);
  assert.equal(requests.length, 1);
});
