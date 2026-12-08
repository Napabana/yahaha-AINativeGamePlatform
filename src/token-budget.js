import { iso, transaction } from './http.js';

export const defaultTokenLimit = 10_000_000;
export const maxTokenLimit = 1_000_000_000_000;
export const tokenCount = (value) => Number.isSafeInteger(value) && value >= 0 && value <= maxTokenLimit;

// UTF-8 request bytes cover text and serialized tools. Count images separately using
// a full context allowance per frame, because the gateway chooses image detail.
export const estimateRoleTokens = (textRequestBytes, maxOutputTokens, imageCount = 0) =>
  textRequestBytes + 1024 + imageCount * 65_536 + maxOutputTokens;

export function budgetSummary(db, userId) {
  const policy = db.prepare('SELECT token_limit AS tokenLimit,revision FROM account_token_policy WHERE user_id=?').get(userId);
  const { tokenLimit, revision } = policy ?? { tokenLimit: defaultTokenLimit, revision: 0 };
  const { consumed, reserved, unknown, unknownCalls } = db.prepare(`SELECT
    coalesce(sum(actual_tokens),0) AS consumed,
    coalesce(sum(reserved_tokens) FILTER(WHERE status='reserved'),0) AS reserved,
    coalesce(sum(reserved_tokens) FILTER(WHERE status='unknown'),0) AS unknown,
    count(*) FILTER(WHERE status='unknown') AS unknownCalls
    FROM model_token_calls WHERE user_id=?`).get(userId);
  return { tokenLimit, revision, consumed, reserved, unknown, unknownCalls,
    available: Math.max(0, tokenLimit - consumed - reserved - unknown) };
}

export function reserveRoleCall(db, task, eventId, phase, tokens, timeoutMs) {
  if (!tokenCount(tokens) || !tokens || !tokenCount(timeoutMs) || !timeoutMs) throw new TypeError('Invalid model reservation');
  return transaction(db, () => {
    const now = iso();
    const live = db.prepare(`SELECT t.owner_id,t.deadline_at FROM generation_tasks t JOIN trace_events e ON e.task_id=t.id
      WHERE t.id=? AND t.owner_id=? AND t.v2_run=? AND t.lease_token=? AND t.lease_until>? AND t.deadline_at>?
      AND t.status='running' AND e.id=? AND e.attempt=t.v2_run AND e.phase=? AND e.role='model' AND e.status='running'`)
      .get(task.id, task.owner_id, task.v2_run, task.lease_token, now, now, eventId, phase);
    if (!live) return 'ROLE_CANCELLED';
    if (db.prepare('SELECT 1 FROM model_token_calls WHERE task_id=? AND attempt=? AND phase=?').get(task.id, task.v2_run, phase)) {
      return 'ROLE_CALL_ALREADY_RESERVED';
    }
    if (tokens > budgetSummary(db, live.owner_id).available) return 'ROLE_ACCOUNT_BUDGET';
    db.prepare(`INSERT INTO model_token_calls(event_id,user_id,task_id,attempt,phase,reserved_tokens,status,source,reserved_at,updated_at,receipt_deadline)
      VALUES(?,?,?,?,?,?,'reserved','dispatch',?,?,?)`).run(eventId, live.owner_id, task.id, task.v2_run, phase, tokens, now, now,
      iso(Math.min(Date.parse(live.deadline_at), Date.now() + timeoutMs) + 60_000));
    return null;
  });
}

export function gatewayUsage(value) {
  const fields = ['input_tokens', 'output_tokens', 'total_tokens'];
  const input = tokenCount(value?.input_tokens) ? value.input_tokens : null;
  const output = tokenCount(value?.output_tokens) ? value.output_tokens : null;
  const sum = input !== null && output !== null ? input + output : null;
  const reported = tokenCount(value?.total_tokens) ? value.total_tokens : null;
  const malformed = value != null && fields.some((field) => Object.hasOwn(value, field) && !tokenCount(value[field]));
  const consistent = !malformed && (sum === null || reported === null || sum === reported) &&
    (reported === null || reported >= Math.max(input ?? 0, output ?? 0));
  const total = reported ?? sum;
  return { input, output, total: consistent && tokenCount(total) ? total : null };
}

export function settleRoleCall(db, eventId, usage, { unused = false } = {}) {
  return transaction(db, () => {
    const before = db.prepare('SELECT * FROM model_token_calls WHERE event_id=?').get(eventId);
    if (!before || !['reserved','unknown'].includes(before.status)) return false;
    const actual = unused ? 0 : tokenCount(usage?.total) ? usage.total : null;
    const status = actual === null ? 'unknown' : actual === 0 ? 'unused' : 'settled';
    const source = unused ? 'no_dispatch' : actual === null ? 'no_receipt' : 'gateway';
    const input = tokenCount(usage?.input) ? usage.input : before.input_tokens;
    const output = tokenCount(usage?.output) ? usage.output : before.output_tokens;
    if (before.status === status && before.source === source && before.input_tokens === input && before.output_tokens === output) return false;
    db.prepare(`UPDATE model_token_calls SET status=?,source=?,actual_tokens=?,input_tokens=?,output_tokens=?,updated_at=? WHERE event_id=?`)
      .run(status, source, actual, input, output, iso(), eventId);
    return true;
  });
}

// Called inside the admin write transaction. A reaped worker can still be winding
// down, so wait past its wire deadline before accepting operator evidence.
export function mayReconcile(row, task, now = iso()) {
  return row.status === 'unknown' &&
    !(task.status === 'running' && task.v2_run === row.attempt && task.lease_until > now) &&
    (row.source !== 'lease_ended' || row.receipt_deadline <= now);
}
