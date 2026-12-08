import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { loadCompanyModel } from '../../src/model.js';
import { PiRoleError, runPiRole } from '../../src/pi-role-session.js';

const probeError = (code) => new PiRoleError(code);
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const print = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
const hasFields = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
const int = (min, max) => ({ type: 'integer', minimum: min, maximum: max });
const object = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const between = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const operands = { left: int(2, 9), right: int(2, 9) };
const missingCallee = 'addNumbers';
const supportedCallees = ['sumNumbers', 'differenceNumbers'];
const choiceId = (choice) => `answer-${choice}`;

function parseArgs(argv) {
  const [flag, directory, ...options] = argv;
  if (flag !== '--task-dir' || !directory || directory.startsWith('--')) throw probeError('PROBE_ARGUMENTS');
  let repair = false;
  let timeoutMs;
  for (let i = 0; i < options.length; i++) {
    if (options[i] === '--repair' && !repair) repair = true;
    else if (options[i] === '--timeout-ms' && timeoutMs === undefined && /^\d{1,6}$/.test(options[i + 1] ?? '')) {
      timeoutMs = Number(options[++i]);
      if (!between(timeoutMs, 1, 120_000)) throw probeError('PROBE_ARGUMENTS');
    } else throw probeError('PROBE_ARGUMENTS');
  }
  return { directory: resolve(directory), repair, timeoutMs };
}

async function saveFixture(directory, name, html, signal) {
  const path = join(directory, name);
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    signal.throwIfAborted();
    await writeFile(temp, html, { flag: 'wx', mode: 0o600 });
    signal.throwIfAborted();
    await rename(temp, path);
  } catch {
    throw probeError(signal.aborted ? 'PROBE_CANCELLED' : 'FIXTURE_WRITE');
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

async function readFailure(directory, expectedHash) {
  let evidence;
  const path = join(directory, 'browser-failure.json');
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > 2048) throw probeError('BROWSER_FAILURE_INVALID');
    const text = await readFile(path, 'utf8');
    if (Buffer.byteLength(text) > 2048) throw probeError('BROWSER_FAILURE_INVALID');
    evidence = JSON.parse(text);
  } catch (error) {
    throw probeError(error?.code === 'ENOENT' ? 'BROWSER_FAILURE_REQUIRED' : 'BROWSER_FAILURE_INVALID');
  }
  if (!hasFields(evidence, ['candidateSha256', 'name', 'message']) ||
      evidence.candidateSha256 !== expectedHash || evidence.name !== 'ReferenceError' ||
      evidence.message !== 'addNumbers is not defined') throw probeError('BROWSER_FAILURE_INVALID');
  return { name: evidence.name, message: evidence.message };
}

function renderFixture({ left, right, choices }, callee) {
  if (![missingCallee, ...supportedCallees].includes(callee)) throw probeError('FIXTURE_ACTION_INVALID');
  const script = `
function sumNumbers(a, b) { return a + b; }
function differenceNumbers(a, b) { return a - b; }
const left = ${left};
const right = ${right};
for (const button of document.querySelectorAll('button')) {
  button.addEventListener('click', () => {
    const correct = ${callee}(left, right);
    document.querySelector('#status').textContent = Number(button.value) === correct ? 'Correct!' : 'Try again.';
  });
}
`;
  const scriptHash = createHash('sha256').update(script).digest('base64');
  const policy = `default-src 'none'; script-src 'sha256-${scriptHash}'; base-uri 'none'; form-action 'none'`;
  const buttons = choices.map((choice) => `<button id="${choiceId(choice)}" value="${choice}" type="button">${choice}</button>`).join(' ');
  const inner = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}"><title>Add two numbers</title></head>
<body><p>What is ${left} + ${right}?</p>${buttons}
<p id="status" role="status">Choose an answer.</p><script>${script}</script></body></html>`;
  const srcdoc = inner.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Pi arithmetic smoke</title></head>
<body><iframe id="fixture" title="Addition game" sandbox="allow-scripts" srcdoc="${srcdoc}"></iframe></body></html>\n`;
}

async function main(signal) {
  const { directory, repair, timeoutMs } = parseArgs(process.argv.slice(2));
  let companyModel;
  try { companyModel = loadCompanyModel(process.env); } catch { throw probeError('MODEL_CONFIG'); }
  async function perform(role, systemPrompt, input, tool) {
    try {
      const { result, metrics, resumed } = await runPiRole({ companyModel, taskDir: directory,
        role, systemPrompt, input, tool, signal, timeoutMs });
      print({ event: 'role_complete', role, resumed, metrics });
      return result;
    } catch (error) {
      print({ event: 'role_failed', role, code: error instanceof PiRoleError ? error.code : 'PROBE_FAILED',
        metrics: error instanceof PiRoleError ? error.metrics : undefined });
      throw error;
    }
  }

  const plan = await perform('planner',
    'Plan a one-question addition game. Use the submit_plan tool exactly once to choose two different single-digit operands from 2 through 9.',
    { goal: 'Offer the player three answers, with exactly one correct sum.' }, {
      name: 'submit_plan', description: 'Submit the two operands for the addition question.',
      parameters: object(operands),
      validate: (value) => hasFields(value, ['left', 'right']) && between(value.left, 2, 9) &&
        between(value.right, 2, 9) && value.left !== value.right,
    });

  const game = await perform('generator',
    'Build the addition game described by the supplied plan. Use submit_game exactly once. Preserve both operands and their order. Provide three different integer answer choices between 0 and 20, exactly one of which is the sum.',
    { plan }, {
      name: 'submit_game', description: 'Submit the operands and answer choices for the browser fixture.',
      parameters: object({ ...operands, choices: { type: 'array', items: int(0, 20), minItems: 3, maxItems: 3 } }),
      validate: (value) => hasFields(value, ['left', 'right', 'choices']) &&
        value.left === plan.left && value.right === plan.right && Array.isArray(value.choices) &&
        value.choices.length === 3 && value.choices.every((choice) => between(choice, 0, 20)) &&
        new Set(value.choices).size === 3 && value.choices.includes(plan.left + plan.right),
    });

  const before = renderFixture(game, missingCallee);
  const hash = sha256(before);
  const answerSelector = `#${choiceId(game.left + game.right)}`;
  if (!repair) {
    await saveFixture(directory, 'before.html', before, signal);
    print({ event: 'browser_failure_pending', fixture: 'before.html', candidateSha256: hash, answerSelector });
    return;
  }

  const browserError = await readFailure(directory, hash);
  const action = await perform('repair',
    'Diagnose the observed browser failure in the one-question addition game from the provided error and fixture excerpt. Use submit_repair exactly once to replace the call target with the existing function that implements addition. Keep the game data unchanged.',
    { game, browserError, fixture: {
      call: 'const correct = addNumbers(left, right);',
      functions: ['function sumNumbers(a, b) { return a + b; }', 'function differenceNumbers(a, b) { return a - b; }'],
    } }, {
      name: 'submit_repair', description: 'Replace the answer-checking call target with a supported fixture function.',
      parameters: object({ action: { type: 'string', enum: ['replace_callee'] }, callee: { type: 'string', enum: supportedCallees } }),
      validate: (value) => hasFields(value, ['action', 'callee']) && value.action === 'replace_callee' && value.callee === 'sumNumbers',
    });
  const after = renderFixture(game, action.callee);
  await saveFixture(directory, 'after.html', after, signal);
  print({ event: 'browser_replay_pending', fixture: 'after.html', candidateSha256: sha256(after), answerSelector });
}

const controller = new AbortController();
const cancel = () => controller.abort();
process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);
try {
  await main(controller.signal);
} catch (error) {
  print({ event: 'probe_failed', code: error instanceof PiRoleError ? error.code : 'PROBE_FAILED' });
  process.exitCode = 1;
} finally {
  process.off('SIGINT', cancel);
  process.off('SIGTERM', cancel);
}
