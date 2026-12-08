// The gateway adapter bounds HTTP and SSE. Pi owns the assistant turn and tool lifecycle.
import { copiesPrivateObservation } from './create-output-privacy.js';
import { sseFramer } from './sse-framer.js';
import { errorReceipt, wireBudget } from './token-wire.js';
import { roleIO } from './v2-role-contract.js';

export const responseByteLimit = roleIO('planner_0').responseBytes;
const eventByteLimit = 4 * 1024 * 1024;
const callId = /^[\w-]{1,128}$/;
const highSurrogate = /[\uD800-\uDBFF]$/;
const lowSurrogate = /^[\uDC00-\uDFFF]/;
// These bits describe presence in a gateway receipt, independently of SDK zero defaults.
export const usageBits = { input: 1, output: 2, cacheRead: 4, cacheWrite: 8, totalTokens: 16 };

export function companyStream({ endpoint, key, modelName, systemPrompt, userMessage, tool, limits, maxTokens, signal, metrics, checkActive, failure }) {
  const result = read();
  return {
    result: () => result,
    async *[Symbol.asyncIterator]() {
      const message = await result;
      yield { type: 'start', partial: message };
      yield { type: 'done', reason: 'toolUse', message };
    },
  };

  async function read() {
    checkActive();
    const body = JSON.stringify({ model: modelName, instructions: systemPrompt,
      input: [{ role: 'user', content: userMessage }], store: false, stream: true, max_output_tokens: maxTokens,
      parallel_tool_calls: false, tool_choice: 'required',
      tools: [{ type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters, strict: false }] });
    metrics.requestBytes = Buffer.byteLength(body);
    if (metrics.requestBytes > limits.envelopeBytes) throw failure('ROLE_INPUT');
    const budget = wireBudget({ body, imageCount: typeof userMessage === 'string' ? 0 : userMessage.length - 1, maxTokens, checkActive, failure });
    function recordUsage(usage) {
      budget?.record(usage);
      if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return;
      // Responses reports cached input, with no separate cache-write meter.
      const counts = { input: usage.input_tokens, output: usage.output_tokens, totalTokens: usage.total_tokens,
        cacheRead: usage.input_tokens_details?.cached_tokens, cacheWrite: 0 };
      for (const [field, value] of Object.entries(counts)) {
        if (!Number.isSafeInteger(value) || value < 0) continue;
        metrics.usage[field] = value;
        metrics.usageKnown |= usageBits[field];
      }
      metrics.usageSamples = Number(Boolean(metrics.usageKnown & ~usageBits.cacheWrite));
    }
    try {
      metrics.requests++;
      const response = await fetch(endpoint, { method: 'POST', redirect: 'manual', signal,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'text/event-stream',
          ...(budget && { 'X-Client-Request-Id': budget.requestId }) }, body });
      metrics.httpStatus = response.status;
      if (!response.ok || !response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream') || !response.body) {
        if (budget) recordUsage(await errorReceipt(response));
        void response.body?.cancel().catch(() => {});
        throw failure('ROLE_HTTP');
      }
      return await readEvents(response.body.getReader(), recordUsage);
    } finally {
      // If the process exits or SQLite is unavailable, the durable hold stays in
      // place. Reaping the task lease then marks the reservation unknown.
      budget?.finish();
    }
  }

  async function readEvents(reader, recordUsage) {
    let terminal, pendingHigh = false, offered, completedTool, doneArguments;
    const wire = {};
    // Keep framing counters out of successful checkpoint schemas.
    const wireFailure = (code) => {
      const error = failure(code);
      if (error.metrics) error.metrics.wire = { ...wire };
      return error;
    };

    function event(text, atEOF) {
      if (text === '[DONE]') return;
      let e;
      try { e = JSON.parse(text); } catch {
        metrics.wireFailure = { ...wire, malformedJSON: 1 };
        throw wireFailure('ROLE_WIRE_JSON');
      }
      if (typeof e?.type !== 'string') throw failure('ROLE_WIRE_FIELD');
      if (e.type.endsWith('.delta')) {
        metrics.deltas++;
        if (e.type === 'response.function_call_arguments.delta') {
          if (typeof e.delta !== 'string' || doneArguments || completedTool) throw failure('ROLE_WIRE_FIELD');
          if (e.delta.length) {
            metrics.argumentDeltaBytes += Buffer.byteLength(e.delta) - (pendingHigh && lowSurrogate.test(e.delta) ? 2 : 0);
            pendingHigh = highSurrogate.test(e.delta);
          }
        }
        return;
      }
      if (++metrics.responseEvents > 64) throw failure('ROLE_LIMIT');
      switch (e.type) {
        case 'response.output_item.added':
        case 'response.output_item.done':
          if (typeof e.item?.type !== 'string') throw failure('ROLE_WIRE_FIELD');
          if (e.item.type !== 'function_call') break;
          if (e.type === 'response.output_item.added') {
            if (++metrics.offeredTools > 1) throw failure('ROLE_LIMIT');
            offered = e.item;
          } else {
            if (completedTool) throw failure('ROLE_LIMIT');
            completedTool = e.item;
          }
          break;
        case 'response.function_call_arguments.done':
          if (typeof e.arguments !== 'string' || doneArguments) throw failure('ROLE_WIRE_FIELD');
          doneArguments = e;
          break;
        case 'response.completed':
        case 'response.incomplete':
        case 'response.failed': {
          const expected = e.type.slice('response.'.length);
          terminal = e.response;
          if (!terminal || typeof terminal !== 'object' || Array.isArray(terminal)) throw failure('ROLE_WIRE_FIELD');
          recordUsage(terminal.usage);
          if (terminal.status !== undefined && terminal.status !== expected) throw failure('ROLE_WIRE_FIELD');
          metrics.upstreamTerminal = { completed: 1, incomplete: 2, failed: 3 }[expected];
          metrics.terminalAtEOF = Number(atEOF);
          if (expected === 'incomplete') throw failure(terminal.incomplete_details?.reason === 'max_output_tokens' ? 'ROLE_OUTPUT_TRUNCATED' : 'ROLE_UPSTREAM_INCOMPLETE');
          if (expected === 'failed') throw failure('ROLE_UPSTREAM_FAILED');
          if (metrics.usage.output > maxTokens) throw failure('ROLE_LIMIT');
          break;
        }
        case 'error':
          recordUsage(e.usage ?? e.error?.usage ?? e.response?.usage);
          throw failure('ROLE_UPSTREAM_ERROR');
      }
    }
    const parser = sseFramer(eventByteLimit, event, wireFailure, wire);
    const done = () => Boolean(terminal);
    try {
      while (!terminal) {
        checkActive();
        let chunk;
        try { chunk = await reader.read(); }
        catch { checkActive(); throw wireFailure('ROLE_STREAM_CUT'); }
        if (chunk.done) {
          parser.end(done);
          break;
        }
        metrics.responseBytes += chunk.value.byteLength;
        if (metrics.responseBytes > limits.responseBytes) throw failure('ROLE_RESPONSE_BYTES');
        parser.push(chunk.value, done);
      }
      if (!terminal) throw wireFailure('ROLE_STREAM_CUT');
      if (terminal.output !== undefined && (!Array.isArray(terminal.output) ||
          terminal.output.some((item) => typeof item?.type !== 'string'))) throw failure('ROLE_WIRE_FIELD');
      const calls = terminal.output?.filter((item) => item.type === 'function_call') ?? [];
      if (calls.length > 1) throw failure('ROLE_LIMIT');
      const call = calls[0] ?? completedTool;
      if (!call) throw failure(offered || doneArguments || metrics.argumentDeltaBytes ? 'ROLE_TOOL_UNFINISHED' : 'ROLE_TOOL_CONTRACT');
      if (call.status !== undefined && call.status !== 'completed') throw failure('ROLE_TOOL_UNFINISHED');
      if (call.name !== tool.name || typeof call.call_id !== 'string' || !callId.test(call.call_id)) throw failure('ROLE_TOOL_CONTRACT');
      if (typeof call.arguments !== 'string') throw failure('ROLE_TOOL_ARGUMENTS');
      if ((offered?.id !== undefined && call.id !== undefined && call.id !== offered.id) ||
          (offered?.call_id !== undefined && call.call_id !== offered.call_id) ||
          (completedTool && (completedTool.call_id !== call.call_id || completedTool.name !== call.name ||
            completedTool.arguments !== call.arguments || (completedTool.status !== undefined && completedTool.status !== 'completed'))) ||
          (doneArguments && (doneArguments.arguments !== call.arguments ||
            (doneArguments.item_id !== undefined && call.id !== undefined && doneArguments.item_id !== call.id)))) {
        throw failure('ROLE_WIRE_FIELD');
      }
      metrics.argumentBytes = Buffer.byteLength(call.arguments);
      if (metrics.argumentDeltaBytes > limits.argumentBytes || metrics.argumentBytes > limits.argumentBytes) throw failure('ROLE_ARGUMENT_BYTES');
      let args;
      try { args = JSON.parse(call.arguments); } catch { throw failure('ROLE_ARGUMENT_JSON'); }
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw failure('ROLE_TOOL_ARGUMENTS');
      if (typeof userMessage === 'string' && copiesPrivateObservation(JSON.parse(userMessage), args)) throw failure('ROLE_TOOL_FIELD');
      return { role: 'assistant', content: [{ type: 'toolCall', id: call.call_id, name: call.name, arguments: args }],
        api: 'openai-responses', provider: 'openai', model: modelName, stopReason: 'toolUse', timestamp: Date.now(),
        usage: { ...metrics.usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    } catch (error) {
      metrics.wireFailure = { ...wire, ...metrics.wireFailure };
      throw error;
    } finally { void reader.cancel().catch(() => {}); }
  }
}
