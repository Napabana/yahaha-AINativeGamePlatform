import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { companyStream } from './pi-role-stream.js';
import { roleBudgets, roleIO, roleRecordBytes } from './v2-role-contract.js';
import { frameLimit } from './create-media.js';

const checkpointVersion = 3;
const eventLimit = 32;
const names = /^[a-z][a-z0-9_]{0,39}$/;
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const usageFields = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'];
const legacyCounters = ['requests','events','turns','agentEnds','toolStarts','toolEnds','toolErrors','assistantMessages',
  'usageSamples','deltas','responseEvents','responseBytes','offeredTools','httpStatus','requestBytes','inputBytes',
  'schemaBytes','argumentBytes','toolValueBytes'];
const previousCounters = [...legacyCounters, 'argumentDeltaBytes','upstreamTerminal','terminalAtEOF','toolExecutions'];
const budgetCounters = [...previousCounters, 'responseByteBudget'];
const counters = [...budgetCounters, 'usageKnown'];
export const roleTimeoutMs = roleBudgets.code.timeoutMs;
export const jobTimeoutMs = 3_600_000;

export class PiRoleError extends Error {
  constructor(code, metrics) {
    super(code);
    this.name = 'PiRoleError';
    this.code = code;
    this.metrics = metrics;
  }
}

function json(value, limit, code) {
  try {
    const text = JSON.stringify(value);
    if (text && Buffer.byteLength(text) <= limit) return text;
  } catch { /* Only a fixed diagnostic code crosses this boundary. */ }
  throw new PiRoleError(code);
}

function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function containsKey(value, key) {
  if (typeof value === 'string') return value.includes(key);
  return value && typeof value === 'object' && Object.entries(value).some(([field, child]) => field.includes(key) || containsKey(child, key));
}

function validatedResult(validate, value, key, metrics, limits) {
  const text = json(value, Infinity, 'ROLE_TOOL_FIELD');
  metrics.toolValueBytes = Buffer.byteLength(text);
  if (metrics.toolValueBytes > limits.resultBytes) throw new PiRoleError('ROLE_RESULT_BYTES');
  try {
    const clean = JSON.parse(text);
    if (!containsKey(clean, key) && validate(clean)) return clean;
  } catch { /* Keep tool payloads and validator exceptions private. */ }
  throw new PiRoleError('ROLE_TOOL_FIELD');
}

function completeMetrics(metrics, allowLegacy = false) {
  const versions = allowLegacy ? [counters, budgetCounters, previousCounters, legacyCounters] : [counters];
  const fields = versions.find((keys) => exactKeys(metrics, [...keys, 'usage']));
  return !!fields && fields.every((field) => isCount(metrics[field])) &&
    (fields !== counters || metrics.usageKnown <= 31) &&
    metrics.requests === 1 && metrics.turns === 1 && metrics.agentEnds === 1 && metrics.assistantMessages === 1 &&
    metrics.events > 0 && metrics.events <= eventLimit && metrics.toolStarts === 1 && metrics.toolEnds === 1 &&
    metrics.toolErrors === 0 && metrics.usageSamples <= 1 &&
    (fields === legacyCounters || (metrics.toolExecutions === 1 && metrics.upstreamTerminal === 1 && metrics.terminalAtEOF <= 1)) &&
    exactKeys(metrics.usage, usageFields) && usageFields.every((field) => isCount(metrics.usage[field]));
}

async function readCheckpoint(path, checkpointLimit) {
  let handle;
  try { handle = await open(path, 'r'); }
  catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw new PiRoleError('CHECKPOINT_READ');
  }
  try {
    if (!(await handle.stat()).isFile()) throw new Error();
    const buffer = Buffer.alloc(checkpointLimit + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > checkpointLimit) throw new Error();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size)));
  } catch { throw new PiRoleError('CHECKPOINT_INVALID'); }
  finally { await handle.close(); }
}

async function saveCheckpoint(path, record, checkActive, checkpointLimit) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, json(record, checkpointLimit, 'CHECKPOINT_WRITE'), { flag: 'wx', mode: 0o600 });
    checkActive();
    await rename(temp, path);
  } catch (error) {
    if (error instanceof PiRoleError) throw error;
    throw new PiRoleError('CHECKPOINT_WRITE');
  } finally { await rm(temp, { force: true }).catch(() => {}); }
}

/** One Responses request and one terminal data-only tool on a fresh Pi Agent. */
export async function runPiRole({ companyModel, taskDir, role, revision = 1, systemPrompt, input, images,
  tool, signal, observe, timeoutMs = 240_000, maxTokens = 1024 } = {}) {
  const metrics = Object.fromEntries(counters.map((field) => [field, 0]));
  metrics.usage = Object.fromEntries(usageFields.map((field) => [field, 0]));
  const failure = (code) => new PiRoleError(code, structuredClone(metrics));
  if (typeof taskDir !== 'string' || !taskDir || typeof role !== 'string' || !names.test(role) ||
      typeof tool?.name !== 'string' || !names.test(tool.name) || typeof tool.validate !== 'function' ||
      typeof tool.description !== 'string' || typeof systemPrompt !== 'string' || !isCount(revision) ||
      !isCount(timeoutMs) || timeoutMs < 1 || timeoutMs > (/^code_\d+$/.test(role) ? roleTimeoutMs : 240_000) ||
      !isCount(maxTokens) || maxTokens < 16 || maxTokens > (/^code_\d+$/.test(role) ? roleBudgets.code.maxTokens : 8192)) throw failure('ROLE_CONFIG');
  const perception = role === 'perception_0';
  if (images !== undefined && (!perception || !Array.isArray(images) || images.length < 1 || images.length > 6 ||
      images.some((image) => !Buffer.isBuffer(image) || image.length > frameLimit ||
      !image.subarray(0, 3).equals(Buffer.from([255, 216, 255]))))) throw failure('ROLE_INPUT');
  const limits = perception ? { ...roleIO(role), inputBytes: 416 * 1024, envelopeBytes: 1280 * 1024 } : roleIO(role);
  const checkpointLimit = roleRecordBytes(role);
  metrics.responseByteBudget = limits.responseBytes;
  const expires = performance.now() + timeoutMs;
  const timeout = AbortSignal.timeout(timeoutMs);
  const stop = new AbortController();
  const active = AbortSignal.any([timeout, stop.signal, ...(signal ? [signal] : [])]);
  const checkActive = () => {
    if (signal?.aborted) throw failure('ROLE_CANCELLED');
    if (timeout.aborted || performance.now() >= expires) throw failure('ROLE_TIMEOUT');
    if (stop.signal.aborted) throw failure('ROLE_LIMIT');
  };
  let unsubscribe, onAbort;
  try {
    let key, endpoint, modelName;
    try {
      key = companyModel.getKey();
      endpoint = new URL(companyModel.endpoint);
      modelName = companyModel.name;
      if (!key || typeof key !== 'string' || typeof modelName !== 'string' || !modelName ||
          !['http:', 'https:'].includes(endpoint.protocol) || endpoint.pathname !== '/v1/responses' ||
          endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error();
    } catch { throw failure('MODEL_CONFIG'); }
    checkActive();
    const userMessage = json(input, limits.inputBytes, 'ROLE_INPUT');
    metrics.inputBytes = Buffer.byteLength(userMessage);
    metrics.schemaBytes = Buffer.byteLength(json(tool.parameters, 16 * 1024, 'ROLE_CONFIG'));
    const signature = json([role, revision, systemPrompt, tool.name, tool.description, tool.parameters,
      userMessage, endpoint.href, modelName, maxTokens, timeoutMs,
      ...(images ? [images.map((bytes) => createHash('sha256').update(bytes).digest('hex'))] : [])], limits.envelopeBytes, 'ROLE_CONFIG');
    const fingerprint = createHash('sha256').update(signature).digest('hex');
    const directory = resolve(taskDir);
    const path = join(directory, `role-${role}.json`);
    try { await mkdir(directory, { recursive: true, mode: 0o700 }); }
    catch { throw failure('CHECKPOINT_WRITE'); }
    const stored = await readCheckpoint(path, checkpointLimit);
    checkActive();
    if (stored !== undefined) {
      if (!exactKeys(stored, ['version', 'role', 'fingerprint', 'result', 'metrics']) ||
          stored.version !== checkpointVersion || stored.role !== role || stored.fingerprint !== fingerprint ||
          !completeMetrics(stored.metrics, true)) throw failure('CHECKPOINT_INVALID');
      // Old records predate this counter. Their historical wire allowance was 4 MiB.
      if (!Object.hasOwn(stored.metrics, 'responseByteBudget')) metrics.responseByteBudget = roleIO('planner_0').responseBytes;
      Object.assign(metrics, stored.metrics);
      if (!Object.hasOwn(stored.metrics, 'usageKnown')) delete metrics.usageKnown;
      let result;
      try { result = validatedResult(tool.validate, stored.result, key, metrics, limits); }
      catch { throw failure('CHECKPOINT_INVALID'); }
      if (metrics.toolValueBytes !== stored.metrics.toolValueBytes) throw failure('CHECKPOINT_INVALID');
      return { result, metrics, resumed: true };
    }

    let Agent;
    try { ({ Agent } = await import('@earendil-works/pi-agent-core')); }
    catch { throw failure('SDK_IMPORT'); }
    checkActive();
    const model = {
      id: modelName, name: modelName, api: 'openai-responses', provider: 'openai',
      baseUrl: `${endpoint.origin}/v1`, reasoning: false, input: images ? ['text','image'] : ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 65_536, maxTokens,
    };
    const imageContent = images?.map((bytes) => ({ type: 'image', mimeType: 'image/jpeg', data: bytes.toString('base64') }));
    const wireContent = imageContent ? [{ type: 'input_text', text: userMessage }, ...imageContent.map(({ data }) =>
      ({ type: 'input_image', image_url: `data:image/jpeg;base64,${data}`, detail: 'auto' }))] : userMessage;
    let result, streams = 0, completedTool = false, diagnostic;
    const agent = new Agent({
      initialState: { systemPrompt, model, tools: [{
        name: tool.name, label: tool.name, description: tool.description,
        // The HTTP adapter advertises the real schema. The local handler validates
        // without SDK coercion or SDK errors that echo private values.
        parameters: { type: 'object', properties: {}, additionalProperties: true },
        execute: async (_id, value) => {
          checkActive();
          if (++metrics.toolExecutions !== 1) { stop.abort(); throw failure('ROLE_LIMIT'); }
          try { result = validatedResult(tool.validate, value, key, metrics, limits); }
          catch (error) { diagnostic = error.code; throw error; }
          return { content: [{ type: 'text', text: 'Accepted.' }], details: {} };
        },
      }] },
      getApiKey: () => key,
      streamFn: (_selectedModel, _context, _options) => {
        checkActive();
        if (++streams !== 1) { stop.abort(); throw failure('ROLE_LIMIT'); }
        const stream = companyStream({ endpoint, key, modelName, systemPrompt, userMessage: wireContent, tool, limits, maxTokens,
          signal: active, metrics, checkActive, failure });
        void stream.result().catch((error) => { diagnostic = error instanceof PiRoleError ? error.code : 'ROLE_TRANSPORT'; });
        return stream;
      },
      toolExecution: 'sequential',
      shouldStopAfterTurn: () => true,
    });
    unsubscribe = agent.subscribe((event) => {
      if (active.aborted || ['message_update','tool_execution_update'].includes(event.type)) return;
      if (++metrics.events > eventLimit) { stop.abort(); return; }
      try {
        switch (event.type) {
          case 'turn_end': if (++metrics.turns > 1) stop.abort(); break;
          case 'agent_end': if (++metrics.agentEnds > 1) stop.abort(); break;
          case 'tool_execution_start':
            if (++metrics.toolStarts > 1 || event.toolName !== tool.name) stop.abort();
            else observe?.('start');
            break;
          case 'tool_execution_end':
            if (++metrics.toolEnds > 1) stop.abort();
            if (event.isError) metrics.toolErrors++;
            else if (event.toolName === tool.name) completedTool = true;
            if (event.toolName === tool.name) observe?.('end', !event.isError, diagnostic);
            break;
          case 'message_end':
            if (event.message?.role === 'assistant' && ++metrics.assistantMessages > 1) stop.abort();
            break;
        }
      } catch { diagnostic = 'ROLE_OBSERVER'; stop.abort(); }
    });
    const interrupted = new Promise((_, reject) => {
      onAbort = () => {
        try { agent.abort(); } catch { /* The active signal also cancels the stream. */ }
        try { checkActive(); } catch (error) { reject(error); }
      };
      active.addEventListener('abort', onAbort, { once: true });
      if (active.aborted) onAbort();
    });
    try {
      await Promise.race([interrupted, Promise.resolve().then(() => {
        checkActive();
        return imageContent ? agent.prompt(userMessage, imageContent) : agent.prompt(userMessage);
      })]);
    } catch (error) {
      checkActive();
      throw failure(diagnostic ?? (error instanceof PiRoleError ? error.code : 'ROLE_SDK_FAILED'));
    }
    checkActive();
    if (diagnostic || agent.state.errorMessage) throw failure(diagnostic ?? 'ROLE_MODEL_FAILED');
    if (!completedTool || result === undefined || !completeMetrics(metrics)) throw failure('ROLE_SDK_TOOL_EXECUTION');
    await saveCheckpoint(path, { version: checkpointVersion, role, fingerprint, result, metrics }, checkActive, checkpointLimit);
    checkActive();
    return { result, metrics, resumed: false };
  } catch (error) {
    checkActive();
    throw failure(error instanceof PiRoleError ? error.code : 'ROLE_SDK_FAILED');
  } finally {
    if (onAbort) active.removeEventListener('abort', onAbort);
    unsubscribe?.();
  }
}
