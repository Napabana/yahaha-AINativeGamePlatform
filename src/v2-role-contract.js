import { caseStepLimit, keys, planValid, sourceLimits, v2Limits } from './web/v2-contract.js';

export const roleBudgets = Object.freeze({
  planner: Object.freeze({ maxTokens: 6144, timeoutMs: 180_000 }),
  coverage: Object.freeze({ maxTokens: 2048, timeoutMs: 90_000 }),
  code: Object.freeze({ maxTokens: 32_768, timeoutMs: 360_000 }),
});

const KiB = 1024;
const standardIO = Object.freeze({ argumentBytes: 8 * KiB, resultBytes: 8 * KiB, inputBytes: 40 * KiB,
  envelopeBytes: 64 * KiB, responseBytes: 4096 * KiB });
const planBytes = Math.min(24 * KiB, v2Limits.data);
// Carry the full plan or previous draft, brief, asset metadata, observations and repair feedback.
// The envelope serializes that JSON again, so allow for escaping plus prompt and schema.
const planningInputIO = { inputBytes: 64 * KiB, envelopeBytes: 160 * KiB };
// At 220 wire bytes per one-character delta, 24 KiB of arguments can cost over 5 MiB.
const plannerIO = Object.freeze({ ...standardIO, ...planningInputIO, argumentBytes: planBytes, resultBytes: planBytes,
  responseBytes: 8192 * KiB });
const reviewIO = Object.freeze({ ...standardIO, ...planningInputIO, argumentBytes: 4 * KiB, resultBytes: 2 * KiB });
// At 220 wire bytes per one-character delta, 256 KiB of argument text costs 55 MiB.
const codeIO = Object.freeze({ ...standardIO, argumentBytes: 256 * KiB, resultBytes: 256 * KiB, inputBytes: 512 * KiB,
  envelopeBytes: 2048 * KiB, responseBytes: 65536 * KiB });
export const roleIO = (role) => /^code_\d+$/.test(role) ? codeIO : /^coverage_\d+$/.test(role) ? reviewIO :
  /^planner_\d+$/.test(role) ? plannerIO : standardIO;
export const roleRecordBytes = (role) => roleIO(role).resultBytes + 16 * KiB;

const object = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const list = (items, minItems, maxItems, uniqueItems = false) => ({ type: 'array', items, minItems,
  ...(maxItems === undefined ? {} : { maxItems }), ...(uniqueItems ? { uniqueItems } : {}) });
const text = (maxLength) => ({ type: 'string', minLength: 1, maxLength, pattern: '\\S' });
const number = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const choice = (...values) => ({ type: 'string', enum: values });

// These are wire-visible shape constraints. Cross-field and brief fidelity checks below
// use the same original inputs as the authoritative bundle contract.
export const legacyPlannerSchema = (assetIds) => planSchema(assetIds, 10);
export const plannerSchema = (assetIds) => planSchema(assetIds, caseStepLimit);

function planSchema(assetIds, stepLimit) {
  return object({ title: text(64), description: text(240), tags: list(text(20), 0, 5, true), objective: text(200),
    requirements: list(object({ quote: { ...text(120), description: 'Exact contiguous substring of the original brief.' }, design: text(200) }), 1, 18),
    assets: list(object({ id: assetIds.length ? choice(...assetIds) : text(36), purpose: text(120) }), assetIds.length, assetIds.length),
    controls: list(object({ key: choice(...keys), en: text(28), zh: text(16) }), 1, 8),
    cases: list(object({ name: text(60), checks: list(number(0, 17), 1), seed: number(0, 0x7fffffff),
      steps: list({ anyOf: [object({ ticks: number(1, 3600), key: choice(''), mode: choice('wait') }),
        object({ ticks: number(1, 3600), key: choice(...keys), mode: choice('keyboard', 'touch') })] }, 1, stepLimit),
      expect: choice('playing', 'win', 'lose') }), 2, 10) });
}

export const reviewSchema = object({ status: choice('covered','missing'), note: { type: 'string', maxLength: 160 } });
const modulePathSchema = { type: 'string', pattern: '^modules/[a-z][a-z0-9-]{0,23}\\.js$' };
// Keep the exact previous JSON representations for matching old SQLite fingerprints.
export const legacyCodeSchema = object({ modules: list(object({ path: modulePathSchema, code: { ...text(7600), minLength: 10 } }), 1, 5) });
function sizedCodeSchema(moduleBytes, totalBytes, argumentBytes) {
  return object({ modules: { ...list(object({ path: modulePathSchema,
    code: { ...text(moduleBytes), minLength: 10, description: `Complete source, at most ${moduleBytes} UTF-8 bytes per module.` },
  }), 1, sourceLimits.modules), description: `Unique paths including modules/main.js. Combined source at most ${totalBytes} UTF-8 bytes. Serialized tool arguments at most ${argumentBytes} UTF-8 bytes.` } });
}
export const previousCodeSchema = sizedCodeSchema(24 * KiB, 40 * KiB, 56 * KiB);
export const codeSchema = sizedCodeSchema(sourceLimits.moduleBytes, sourceLimits.totalBytes, codeIO.argumentBytes);

export function plannerIssues(plan, brief, assetIds, schema = plannerSchema(assetIds)) {
  const issues = [];
  const add = (path, message) => { if (issues.length < 8) issues.push(`${path}: ${message}`); };
  function shape(value, rule, path) {
    if (issues.length === 8) return;
    if (rule.anyOf) {
      const [wait, input] = rule.anyOf;
      shape(value, value?.mode === 'wait' ? wait : input, path);
    } else if (rule.type === 'object') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) { add(path, 'expected object'); return; }
      if (Object.keys(value).some((key) => !Object.hasOwn(rule.properties, key))) add(path, 'remove unknown fields');
      for (const key of rule.required) {
        if (!Object.hasOwn(value, key)) add(`${path}.${key}`, 'required');
        else shape(value[key], rule.properties[key], `${path}.${key}`);
      }
    } else if (rule.type === 'array') {
      if (!Array.isArray(value)) { add(path, 'expected array'); return; }
      if (value.length < rule.minItems || value.length > (rule.maxItems ?? Infinity)) {
        add(path, 'expected ' + (rule.minItems === rule.maxItems ? `${rule.minItems} items` : `${rule.minItems}–${rule.maxItems} items`));
        return;
      }
      if (rule.uniqueItems && new Set(value).size !== value.length) add(path, 'items must be unique');
      value.forEach((item, i) => shape(item, rule.items, `${path}[${i}]`));
    } else if (rule.type === 'string') {
      if (typeof value !== 'string') add(path, 'expected string');
      else if (rule.enum && !rule.enum.includes(value)) add(path, path.endsWith('.id') ? 'use an original upload ID' :
        `use one of ${rule.enum.map((entry) => JSON.stringify(entry)).join(', ')}`);
      else if (rule.minLength && (!value.trim() || value.length > rule.maxLength)) add(path, `expected 1–${rule.maxLength} characters`);
    } else if (!Number.isInteger(value) || value < rule.minimum || value > rule.maximum) {
      add(path, `expected integer ${rule.minimum}–${rule.maximum}`);
    }
  }
  shape(plan, schema, '$');
  if (issues.length) return issues;
  const unique = (items, key, path) => {
    const seen = new Set();
    items.forEach((item, index) => {
      if (seen.has(item[key])) add(`${path}[${index}].${key}`, 'duplicate');
      seen.add(item[key]);
    });
    return seen;
  };
  unique(plan.assets, 'id', '$.assets');
  const controls = unique(plan.controls, 'key', '$.controls');
  const checked = new Set();
  const exercised = new Set();
  let touch = false, controlledWin = false;
  plan.requirements.forEach(({ quote }, i) => {
    if (!brief.includes(quote)) add(`$.requirements[${i}].quote`, 'copy an exact substring of the original brief');
  });
  plan.cases.forEach(({ checks, steps, expect }, i) => {
    const path = `$.cases[${i}]`;
    checks.forEach((index, j) => {
      if (index >= plan.requirements.length) add(`${path}.checks[${j}]`, 'reference an existing zero-based requirement');
      else checked.add(index);
    });
    let ticks = 0;
    steps.forEach(({ mode, key, ticks: stepTicks }, j) => {
      ticks += stepTicks;
      if (mode === 'wait') return;
      if (!controls.has(key)) add(`${path}.steps[${j}].key`, 'use a key declared in controls');
      exercised.add(key);
      touch ||= mode === 'touch';
      controlledWin ||= expect === 'win';
    });
    if (ticks > 3900) add(`${path}.steps`, 'total ticks must be at most 3900');
  });
  if (!touch) add('$.cases', 'include a touch step');
  if (!controlledWin) add('$.cases', 'include a win case with input');
  plan.requirements.forEach((_, i) => { if (!checked.has(i)) add(`$.requirements[${i}]`, 'reference in cases.checks'); });
  plan.controls.forEach(({ key }, i) => { if (!exercised.has(key)) add(`$.controls[${i}].key`, 'exercise in a case step'); });
  if (!issues.length && !planValid(plan, brief, assetIds)) add('$', 'failed the bundle plan contract');
  return issues;
}
