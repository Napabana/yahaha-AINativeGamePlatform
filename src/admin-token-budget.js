import { appendAudit } from './admin-console.js';
import { idempotency } from './game-lifecycle.js';
import { ApiError, fields, invalid, iso, notFound, transaction } from './http.js';
import { budgetSummary, mayReconcile, tokenCount } from './token-budget.js';
import { roleRequestId } from './token-wire.js';
import { uuid } from './web/scene-contract.js';

const route = '/api/v1/admin/users/:id/token-budget';
const eventNumber = (s) => typeof s === 'string' && /^[1-9]\d{0,14}$/.test(s);
const conflict = () => new ApiError(409, 'TOKEN_BUDGET_STATE_CHANGED', 'Refresh the budget and check the latest call state.');

export function registerAdminTokenBudget(app, { db, origin, operatorRead }) {
  const read = { onRequest: operatorRead };
  const write = { onRequest: [...operatorRead, origin], bodyLimit: 1024 };
  const user = db.prepare('SELECT 1 FROM users WHERE id=?');
  const task = db.prepare('SELECT status,v2_run,lease_until FROM generation_tasks WHERE id=?');
  const find = db.prepare('SELECT * FROM model_token_calls WHERE user_id=? AND event_id=?');
  const journal = db.prepare(`SELECT status,source,actual_tokens,input_tokens,output_tokens,recorded_at
    FROM model_token_journal WHERE event_id=? ORDER BY id`);
  function account(id) {
    if (!uuid.test(id) || !user.get(id)) throw notFound();
    return id;
  }
  const present = ({ receipt_deadline, ...row }) => ({ ...row,
    requestId: roleRequestId(row.task_id, row.event_id),
    canReconcile: mayReconcile({ ...row, receipt_deadline }, task.get(row.task_id)), history: journal.all(row.event_id) });
  app.get(route, read, async ({ params, query }) => {
    const owner = account(params.id);
    const { before, status, ...extra } = query;
    if (Object.keys(extra).length || before !== undefined && !eventNumber(before) ||
        status !== undefined && !['reserved','unknown','settled','unused'].includes(status)) throw invalid();
    const calls = db.prepare(`SELECT * FROM model_token_calls WHERE user_id=? AND event_id<? AND (? IS NULL OR status=?)
      ORDER BY event_id DESC LIMIT 21`).all(owner, before ? Number(before) : Number.MAX_SAFE_INTEGER, status ?? null, status ?? null);
    const { n } = db.prepare(`SELECT count(*) AS n FROM trace_events e JOIN generation_tasks t ON t.id=e.task_id
      WHERE t.owner_id=? AND e.role='model' AND e.status<>'resumed' AND NOT EXISTS(SELECT 1 FROM model_token_calls c WHERE c.event_id=e.id)
      AND (e.details IS NULL OR json_extract(e.details,'$.metrics.requests') IS NOT 0)
      AND t.v2_run IS NOT NULL`).get(owner);
    return { ...budgetSummary(db, owner), unledgeredModelEvents: n, calls: calls.slice(0, 20).map(present),
      nextBefore: calls.length > 20 ? calls[19].event_id : null };
  });
  function change(request, operation, apply) {
    const owner = account(request.params.id);
    const replay = idempotency(db, request, operation, { params: request.params, body: request.body });
    return transaction(db, () => {
      if (!db.prepare('SELECT 1 FROM operators WHERE user_id=?').get(request.user.id)) throw new ApiError(403, 'OPERATOR_REQUIRED', 'An operator account is required.');
      return (replay.replay() ?? replay.store(200, apply(owner))).body;
    });
  }
  app.post(route, write, (request) => {
    fields(request.body, ['tokenLimit','revision']);
    const { tokenLimit, revision } = request.body;
    if (!tokenCount(tokenLimit) || !Number.isSafeInteger(revision) || revision < 0) throw invalid();
    return change(request, 'admin-token-limit', (owner) => {
      const before = budgetSummary(db, owner);
      if (revision !== before.revision) throw conflict();
      db.prepare(`INSERT INTO account_token_policy VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE
        SET token_limit=excluded.token_limit,revision=excluded.revision`).run(owner, tokenLimit, revision + 1);
      const after = budgetSummary(db, owner);
      appendAudit(db, { actor: request.user.id, action: 'account-token-limit', target: owner, reason: 'ACCOUNT_POLICY_UPDATE',
        before: { tokenLimit: before.tokenLimit, revision }, after: { tokenLimit, revision: after.revision } });
      return after;
    });
  });
  app.post(`${route}/:eventId/reconcile`, write, (request) => {
    fields(request.body, ['tokens','reason','confirmed']);
    const { tokens, reason, confirmed } = request.body;
    if (!eventNumber(request.params.eventId) || !tokenCount(tokens) || confirmed !== true ||
        reason !== (tokens ? 'PROVIDER_USAGE_CONFIRMED' : 'PROVIDER_NO_CHARGE_CONFIRMED')) throw invalid();
    return change(request, 'admin-token-reconciliation', (owner) => {
      const id = Number(request.params.eventId);
      const before = find.get(owner, id);
      if (!before) throw notFound();
      if (!mayReconcile(before, task.get(before.task_id))) throw conflict();
      if (tokens < (before.input_tokens ?? 0) + (before.output_tokens ?? 0)) throw invalid('The total cannot be less than recorded input and output.');
      const status = tokens ? 'settled' : 'unused';
      db.prepare(`UPDATE model_token_calls SET status=?,source='operator',actual_tokens=?,updated_at=? WHERE event_id=?`)
        .run(status, tokens, iso(), id);
      appendAudit(db, { actor: request.user.id, action: 'model-token-reconciliation', target: owner, reason,
        before: { eventId: id, taskId: before.task_id, attempt: before.attempt, status: before.status, held: before.reserved_tokens },
        after: { eventId: id, status, tokens } });
      return { eventId: id, status, tokens };
    });
  });
}
