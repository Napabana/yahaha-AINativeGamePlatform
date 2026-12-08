import { AsyncLocalStorage } from 'node:async_hooks';
import { estimateRoleTokens, gatewayUsage, reserveRoleCall, settleRoleCall } from './token-budget.js';

const calls = new AsyncLocalStorage();
export const withTokenCall = (scope, run) => calls.run(scope, run);
export const roleRequestId = (taskId, eventId) => `yahaha-${taskId}-${eventId}`;

export function wireBudget({ body, imageCount, maxTokens, checkActive, failure }) {
  const scope = calls.getStore();
  if (!scope) return null;
  const { db, task, eventId, phase, timeoutMs } = scope;
  let text = body;
  if (imageCount) {
    // Exclude only actual image bytes. Similar strings in the prompt still count.
    const request = JSON.parse(body);
    for (const part of request.input[0].content) {
      if (part.type === 'input_image') part.image_url = 'embedded image';
    }
    text = JSON.stringify(request);
  }
  const denial = reserveRoleCall(db, task, eventId, phase, estimateRoleTokens(Buffer.byteLength(text), maxTokens, imageCount), timeoutMs);
  if (denial) throw failure(denial);
  try { checkActive(); }
  catch (error) { settleRoleCall(db, eventId, null, { unused: true }); throw error; }
  let usage;
  return {
    requestId: roleRequestId(task.id, eventId),
    record(value) { usage = gatewayUsage(value); },
    finish() { settleRoleCall(db, eventId, usage); },
  };
}

// Only read a small JSON error envelope. Raw diagnostics never cross this adapter.
export async function errorReceipt(response) {
  if (!response.body || !/^application\/(?:json|problem\+json)\b/i.test(response.headers.get('content-type') ?? '')) return;
  const reader = response.body.getReader();
  const parts = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 32 * 1024) return;
      parts.push(Buffer.from(value));
    }
    const value = JSON.parse(Buffer.concat(parts).toString('utf8'));
    return value?.usage ?? value?.response?.usage ?? value?.error?.usage;
  } catch { return undefined; }
  finally { void reader.cancel().catch(() => {}); }
}
