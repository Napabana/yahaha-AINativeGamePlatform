import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { coverageSchema, validCoverage } from './create-planning.js';
import { runPiRole } from './pi-role-session.js';
import { usageBits } from './pi-role-stream.js';
import { plannerIssues, plannerSchema, roleBudgets } from './v2-role-contract.js';

const brief = 'Jump over railway sleepers.';
const plan = { title: 'Railway', description: brief, objective: brief, tags: ['runner'], assets: [],
  requirements: [{ quote: brief, design: 'Jump over sleepers.' }], controls: [{ key: 'ArrowUp', en: 'Jump', zh: '跳' }],
  cases: ['keyboard', 'touch'].map((mode) => ({ name: mode, checks: [0], seed: 1, expect: 'win',
    steps: [{ ticks: 1, key: 'ArrowUp', mode }] })) };
const sse = (type, response) => `data: ${JSON.stringify({ type, response })}\n\n`;

test('production planner budget and schema reach Responses and real Pi hands the root object to the validator', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'yahaha-planner-wire-'));
  const parameters = plannerSchema([]);
  const requests = [];
  const malformed = structuredClone(plan);
  malformed.cases[1].steps[0].ticks = '1';
  const longer = structuredClone(plan);
  longer.cases[1].steps = Array.from({ length: 20 }, () => ({ ticks: 1, key: 'ArrowUp', mode: 'touch' }));
  const covered = { status: 'covered', missing: [] };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const usage = requests.length === 4 ? { input_tokens: 0, input_tokens_details: { cached_tokens: 0 } } :
      { input_tokens: 825, output_tokens: requests.length === 5 ? 400 : 3813, total_tokens: requests.length === 5 ? 1225 : 4638 };
    if (requests.length === 3) {
      res.end(sse('response.incomplete', { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage }));
      return;
    }
    const value = [malformed, plan, null, longer, covered][requests.length - 1];
    res.end(sse('response.completed', { status: 'completed', usage, output: [{ type: 'function_call', name: 'submit_result',
      call_id: 'call_fixture', arguments: JSON.stringify(value) }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.close(); server.closeAllConnections(); await rm(dir, { recursive: true, force: true }); });
  let issues;
  const run = (role, input, { tool, maxTokens = roleBudgets.planner.maxTokens } = {}) => runPiRole({
    companyModel: { endpoint: `http://127.0.0.1:${server.address().port}/v1/responses`,
      name: 'gpt-6.2-sol', getKey: () => 'synthetic-fixture-key' }, taskDir: dir, role, input, systemPrompt: 'Plan a game.',
    maxTokens, timeoutMs: 5000,
    tool: tool ?? { name: 'submit_result', description: 'Submit game plan', parameters,
      validate: (value) => { issues = plannerIssues(value, brief, [], parameters); return !issues.length; } } });
  await assert.rejects(run('planner_0', { brief }), (error) => error.code === 'ROLE_TOOL_FIELD' &&
    error.metrics.httpStatus === 200 && error.metrics.upstreamTerminal === 1 &&
    error.metrics.toolStarts === 1 && error.metrics.toolExecutions === 1 && error.metrics.toolErrors === 1 && error.metrics.usage.output === 3813);
  assert.deepEqual(issues, ['$.cases[1].steps[0].ticks: expected integer 1–3600']);
  const { result, metrics } = await run('planner_1', { brief, feedback: issues });
  assert.deepEqual(result, plan);
  assert.deepEqual(requests[0].tools[0].parameters, parameters);
  assert.equal(requests[0].max_output_tokens, roleBudgets.planner.maxTokens);
  assert.equal(JSON.parse(requests[1].input[0].content).brief, brief);
  assert.equal(metrics.usage.input, 825);
  assert.equal(metrics.argumentBytes, Buffer.byteLength(JSON.stringify(plan)));
  assert.equal(metrics.toolValueBytes, metrics.argumentBytes);
  assert.ok(metrics.requestBytes > metrics.schemaBytes + metrics.inputBytes);
  await assert.rejects(run('planner_2', { brief }), (error) => error.code === 'ROLE_OUTPUT_TRUNCATED' &&
    error.metrics.upstreamTerminal === 2 && error.metrics.toolStarts === 0 && error.metrics.usage.output === 3813);

  const partial = await run('planner_2', { brief });
  assert.deepEqual(partial.result, longer);
  const mask = usageBits.input | usageBits.cacheRead | usageBits.cacheWrite;
  assert.equal(partial.metrics.usageKnown, mask);
  assert.equal(partial.metrics.usage.input, 0);
  assert.equal(partial.metrics.usage.cacheRead, 0);
  assert.equal(partial.metrics.usageSamples, 1);
  const resumed = await run('planner_2', { brief });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.metrics.usageKnown, mask);
  const path = join(dir, 'role-planner_2.json');
  const historical = JSON.parse(await readFile(path, 'utf8'));
  delete historical.metrics.usageKnown;
  await writeFile(path, JSON.stringify(historical));
  const legacy = await run('planner_2', { brief });
  assert.equal(legacy.resumed, true);
  assert.equal(Object.hasOwn(legacy.metrics, 'usageKnown'), false);

  const review = () => run('coverage_2', { brief, plan: longer }, { maxTokens: roleBudgets.coverage.maxTokens,
    tool: { name: 'submit_result', description: 'Submit coverage', parameters: coverageSchema, validate: validCoverage } });
  assert.deepEqual((await review()).result, covered);
  assert.equal((await review()).resumed, true);
  assert.deepEqual(JSON.parse(requests[4].input[0].content).plan, longer);
  assert.equal(requests.length, 5);
});
