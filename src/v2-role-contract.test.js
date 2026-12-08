import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plannerIssues, plannerSchema, roleBudgets } from './v2-role-contract.js';

const brief = 'Three railway lanes. Jump and slide. Use the uploaded dog.';
const id = '12345678-1234-1234-1234-123456789abc';
const draft = () => ({ title: 'Railway Run', description: brief, objective: 'Reach the finish', tags: ['runner'],
  requirements: [{ quote: 'Jump and slide.', design: 'Jump over sleepers and slide under gates.' }],
  assets: [{ id, purpose: 'Dog player' }], controls: [{ key: 'ArrowUp', en: 'Jump', zh: '跳' }, { key: 'ArrowDown', en: 'Slide', zh: '滑' }],
  cases: [{ name: 'Finish', checks: [0], seed: 1, steps: [{ ticks: 1, key: 'ArrowUp', mode: 'keyboard' },
    { ticks: 12, key: '', mode: 'wait' }, { ticks: 1, key: 'ArrowDown', mode: 'touch' }], expect: 'win' },
  { name: 'Collision', checks: [0], seed: 1, steps: [{ ticks: 14, key: '', mode: 'wait' }], expect: 'lose' }] });

test('planner wire schema advertises nested bounds, exact fields and original upload IDs', () => {
  const schema = plannerSchema([id]);
  assert.deepEqual(schema.properties.assets.items.properties.id.enum, [id]);
  assert.equal(schema.properties.assets.maxItems, 1);
  assert.equal(schema.properties.requirements.maxItems, 18);
  assert.equal(schema.properties.cases.items.properties.steps.maxItems, 10);
  const [wait, input] = schema.properties.cases.items.properties.steps.items.anyOf;
  assert.deepEqual(wait.required, ['ticks', 'key', 'mode']);
  assert.deepEqual(wait.properties.key.enum, ['']);
  assert.equal(input.additionalProperties, false);
  assert.ok(roleBudgets.planner.maxTokens > 3813);
  assert.ok(roleBudgets.coverage.maxTokens > 400);
  assert.ok(roleBudgets.code.maxTokens > 4096);
  assert.deepEqual(plannerIssues(draft(), brief, [id]), []);
});

test('planner diagnoses paths without returning private field names or values', () => {
  const plan = draft();
  plan.assets[0].id = 'private argument';
  plan['private unknown field'] = 'private value';
  plan.cases[1].steps[0].key = 'ArrowUp';
  const issues = plannerIssues(plan, brief, [id]);
  assert.ok(issues.some((issue) => issue.startsWith('$.assets[0].id:')));
  assert.ok(issues.some((issue) => issue.startsWith('$.cases[1].steps[0].key:')));
  assert.doesNotMatch(issues.join(' '), /private|12345678/);
});

test('planner diagnoses cross-field requirements using the original brief', () => {
  const plan = draft();
  plan.requirements[0].quote = 'Jump or slide.';
  plan.cases[0].steps[1].ticks = 3600;
  plan.cases[0].steps[2] = { ticks: 500, mode: 'keyboard', key: 'KeyW' };
  plan.cases[1].checks = [1];
  const paths = plannerIssues(plan, brief, [id]).map((issue) => issue.split(':')[0]);
  for (const path of ['$.requirements[0].quote', '$.cases[0].steps[2].key', '$.cases[0].steps', '$.cases[1].checks[0]', '$.cases', '$.controls[1].key']) {
    assert.ok(paths.includes(path), path);
  }
});
