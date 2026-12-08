import { readFileSync } from 'node:fs';

export class GenerationError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const modelName = 'gpt-6.2-sol';
const secretPath = '/run/secrets/company_model_key';
const keyPattern = /^[\x21-\x7e]+$/;

export function loadCompanyModel(env) {
  let url;
  try { url = new URL(env.COMPANY_MODEL_BASE_URL); } catch { throw new Error('Invalid COMPANY_MODEL_BASE_URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      !['/', '/v1', '/v1/', '/v1/responses'].includes(url.pathname)) throw new Error('Invalid COMPANY_MODEL_BASE_URL');
  if (env.COMPANY_MODEL_NAME !== modelName) throw new Error('Invalid COMPANY_MODEL_NAME');
  let key;
  try { key = readFileSync(secretPath, 'utf8').trim(); } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Company model secret mount is unreadable');
    key = env.COMPANY_MODEL_KEY?.trim();
  }
  if (key && !keyPattern.test(key)) throw new Error('Invalid company model secret');
  return { endpoint: `${url.origin}/v1/responses`, name: modelName, getKey: () => key };
}

export function modelConfigured(model) {
  return Boolean(model?.endpoint && model.name === modelName && model.getKey?.());
}

const failure = (message) => new GenerationError('MODEL_FAILED', message);
async function boundedJson(response) {
  const reader = response.body?.getReader();
  if (!reader) throw failure('The company model returned an empty response.');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      size += value.byteLength;
      if (size > 128 * 1024) throw failure('The company model response exceeded its size limit.');
      text += decoder.decode(value, { stream: true });
    }
  } finally { void reader.cancel().catch(() => {}); }
}

function schemaUnsupported(status, body) {
  if (![400, 422].includes(status)) return false;
  const error = body?.error;
  const param = typeof error?.param === 'string' ? error.param : '';
  const code = typeof error?.code === 'string' ? error.code : '';
  const message = typeof error?.message === 'string' ? error.message : '';
  const formatField = /^(?:text(?:\.format(?:\..+)?)?|response_format)$/.test(param);
  const unsupported = /^(?:unsupported_(?:parameter|value|feature)|unknown_parameter|unrecognized_parameter)$/.test(code);
  if (formatField && unsupported) return true;
  return /\b(?:text\.format|json_schema|response_format)\b/i.test(message) &&
    /\b(?:not supported|unsupported|unknown (?:field|parameter)|unrecognized (?:field|parameter))\b/i.test(message);
}

function httpFailure(status) {
  if (status >= 300 && status < 400) return failure('The company model gateway returned a redirect. Check the configured address.');
  if (status === 401 || status === 403) return failure('The company model gateway denied access. Ask the operator to check its configuration.');
  if (status === 429) return failure('The company model gateway is at its request limit. Try again later.');
  if (status === 404) return failure('The company model endpoint or model was not found. Ask the operator to check the configuration.');
  if (status >= 500) return failure('The company model gateway is unavailable. Try again later.');
  return failure('The company model gateway rejected the generation request.');
}

function readOutput(result, key) {
  if (!result || result.error || result.incomplete_details || (result.status != null && result.status !== 'completed')) {
    throw failure('The company model did not complete its response. Try a simpler idea.');
  }
  const parts = [];
  let refused = false;
  const outputs = Array.isArray(result.output) ? result.output : [];
  for (const item of outputs) {
    if (item?.type === 'refusal') refused = true;
    if (item?.type === 'output_text' && typeof item.text === 'string') parts.push(item.text);
    if (item?.type !== 'message' || (item.role != null && item.role !== 'assistant')) continue;
    if (item.status != null && item.status !== 'completed') throw failure('The company model returned an unfinished message.');
    for (const part of Array.isArray(item.content) ? item.content : []) {
      if (part?.type === 'refusal') refused = true;
      if (part?.type === 'output_text' && typeof part.text === 'string') parts.push(part.text);
    }
  }
  if (refused) throw failure('The company model declined this brief. Try a different game idea.');
  const content = parts.join('') || (typeof result.output_text === 'string' ? result.output_text : '');
  if (!content.trim()) throw failure('The company model returned no game data.');
  let output = null;
  let outputIssue;
  const size = Buffer.byteLength(content);
  if (size > 24_000) {
    outputIssue = `At $: expected a JSON object of at most 24000 bytes; got ${size} bytes.`;
  } else {
    try { output = JSON.parse(content); } catch { outputIssue = 'At $: expected a JSON object; got malformed JSON.'; }
  }
  if (output !== null) {
    const nodes = [[output, 0]];
    while (nodes.length) {
      const [node, depth] = nodes.pop();
      if (depth > 20) {
        output = null;
        outputIssue = 'At $: expected a JSON object with nesting depth at most 20; got deeper JSON.';
        break;
      }
      if (typeof node === 'string' && node.includes(key)) throw failure('The company model returned invalid game data.');
      if (node && typeof node === 'object') for (const [field, value] of Object.entries(node)) {
        if (field.includes(key)) throw failure('The company model returned invalid game data.');
        nodes.push([value, depth + 1]);
      }
    }
  }
  const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const id = typeof result.id === 'string' && /^[A-Za-z0-9._:-]{1,160}$/.test(result.id) && !result.id.includes(key) ? result.id : null;
  return { output, ...(outputIssue && { outputIssue }), stats: { responseId: id,
    inputTokens: count(result.usage?.input_tokens), outputTokens: count(result.usage?.output_tokens), totalTokens: count(result.usage?.total_tokens) } };
}

export async function infer(model, { system, input, schema, tokens }, parent) {
  parent?.throwIfAborted();
  if (!modelConfigured(model)) throw failure('Game generation is missing its company model configuration.');
  if (!Number.isInteger(tokens) || tokens < 16 || tokens > 4096) throw failure('Invalid generation token budget.');
  const key = model.getKey();
  const timeout = AbortSignal.timeout(85_000);
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
  const format = { type: 'json_schema', name: 'game_data', strict: false, schema };
  const instructions = `${system}\nReturn exactly one JSON object, with no markdown or surrounding text. Use the required fields, exact types and bounds below. Omit inapplicable optional fields. Do not use null or add keys. JSON Schema: ${JSON.stringify(schema)}`;
  const request = { model: model.name, store: false, stream: false, max_output_tokens: tokens,
    input: [{ role: 'system', content: instructions }, { role: 'user', content: JSON.stringify(input) }], text: { format } };
  async function post(body) {
    signal.throwIfAborted();
    const payload = JSON.stringify(body);
    if (Buffer.byteLength(payload) > 64 * 1024) throw failure('The generation request exceeded its size limit.');
    return fetch(model.endpoint, { method: 'POST', redirect: 'manual', signal,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: payload });
  }
  try {
    let response = await post(request);
    if ([400, 422].includes(response.status)) {
      const diagnostic = await boundedJson(response).catch(() => null);
      if (!schemaUnsupported(response.status, diagnostic)) throw httpFailure(response.status);
      // Retry only an explicitly unsupported format. Keep the prompt, endpoint and request limits.
      const { text, ...compatible } = request;
      response = await post(compatible);
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw httpFailure(response.status);
    }
    return readOutput(await boundedJson(response), key);
  } catch (error) {
    parent?.throwIfAborted();
    if (timeout.aborted) throw new GenerationError('MODEL_TIMEOUT', 'The company model exceeded its time limit. Try a simpler idea.');
    if (error instanceof GenerationError) throw error;
    throw failure('The company model response could not be read. Try again later.');
  }
}
