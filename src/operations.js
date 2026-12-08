import { ApiError, fields, invalid, iso, notFound, transaction } from './http.js';
import { uuid } from './web/scene-contract.js';
import { canRetry, taskHistoryRow, trace, uncertainCodes } from './trace.js';
import { taskProgress } from './task-inputs.js';

const api = '/api/v1';
const admin = `${api}/admin`;
const taskFields = 'id,status,v2_run,attempt,current_step,error_code,error_message,created_at,updated_at,finished_at,manual_retries';
const resultFields = `v.game_id,v.version_id,v.source_task_id,CASE WHEN l.archived_at IS NOT NULL THEN 'archived'
  WHEN g.current_version_id=v.version_id AND g.status='published' THEN 'published' ELSE 'draft' END AS status`;
const resultJoin = `FROM game_version_details v JOIN games g ON g.id=v.game_id LEFT JOIN game_lifecycle l ON l.game_id=g.id`;
const checkpointFields = 'stage,revision,attempt,input_sha,output_sha,event_id,completed_at';
const historyCursor = (row) => Buffer.from(JSON.stringify([row.createdAt, row.id])).toString('base64url');
const wireCounters = ['httpStatus','requests','responseBytes','responseEvents','deltas','argumentDeltaBytes','argumentBytes',
  'responseByteBudget','upstreamTerminal','terminalAtEOF','offeredTools','toolStarts','toolExecutions'];
const frameCounters = ['wireCR','wireLF','wireCRLF','wireFrameBytes','wireFrameAtEOF','wireEOF','malformedJSON'];
const counts = (record, names) => Object.fromEntries(names.filter((name) => Number.isSafeInteger(record?.[name]) && record[name] >= 0)
  .map((name) => [name, record[name]]));
function historyEvent({ details, ...event }) {
  if (event.role !== 'model' || !['uncertain','failed'].includes(event.status) || !details) return event;
  try {
    const { roleCode, metrics } = JSON.parse(details);
    if (typeof roleCode === 'string' && /^ROLE_[A-Z_]{1,48}$/.test(roleCode)) {
      return { ...event, diagnostic: { roleCode, ...counts(metrics, wireCounters), ...counts(metrics?.wireFailure, frameCounters) } };
    }
  } catch { /* A malformed diagnostic should not hide this event. */ }
  return event;
}

function cursor(value) {
  if (value === undefined) return [];
  try {
    if (typeof value !== 'string' || !/^[\w-]{1,128}$/.test(value)) throw invalid();
    const decoded = JSON.parse(Buffer.from(value, 'base64url'));
    if (!Array.isArray(decoded) || decoded.length !== 2 || typeof decoded[0] !== 'string' ||
        new Date(decoded[0]).toISOString() !== decoded[0] || typeof decoded[1] !== 'string' || !uuid.test(decoded[1])) throw invalid();
    return decoded;
  } catch { throw invalid('Invalid history cursor.'); }
}

export function registerOperations(app, { db, authenticated, origin }) {
  const operator = db.prepare('SELECT 1 FROM operators WHERE user_id=?');
  const requireOperator = async (request) => {
    if (!operator.get(request.user.id)) throw new ApiError(403, 'OPERATOR_REQUIRED', 'An operator account is required.');
  };
  const operatorRead = [authenticated, requireOperator];
  const ownerRead = { onRequest: authenticated };
  const byTask = db.prepare(`SELECT ${resultFields} ${resultJoin} WHERE v.source_task_id=?`);
  const byGame = db.prepare(`SELECT ${resultFields} ${resultJoin} WHERE v.game_id=? ORDER BY v.version_no DESC LIMIT 1`);
  const byVersion = db.prepare(`SELECT ${resultFields} ${resultJoin} WHERE v.version_id=?`);
  const task = db.prepare(`SELECT ${taskFields},owner_id FROM generation_tasks WHERE id=?`);
  const committed = (row) => row && { gameId: row.game_id, versionId: row.version_id, status: row.status };

  app.get(`${api}/tasks`, ownerRead, async (request) => {
    const { status, after, ...extra } = request.query;
    if (Object.keys(extra).length || (status !== undefined && !['pending','running','succeeded','failed'].includes(status))) throw invalid();
    const position = cursor(after);
    const rows = db.prepare(`SELECT ${taskFields} FROM generation_tasks WHERE owner_id=? ${status ? 'AND status=?' : ''}
      ${position.length ? 'AND (created_at,id)<(?,?)' : ''} ORDER BY created_at DESC,id DESC LIMIT 21`)
      .all(request.user.id, ...(status ? [status] : []), ...position);
    const items = rows.slice(0, 20).map((row) => ({ ...taskHistoryRow(row), ...taskProgress(db, row), result: committed(byTask.get(row.id)) ?? null }));
    return { items, nextCursor: rows.length > items.length ? historyCursor(items.at(-1)) : null };
  });
  app.get(`${api}/tasks/:taskId/history`, ownerRead, async (request) => {
    const row = task.get(request.params.taskId);
    if (row?.owner_id !== request.user.id) throw notFound();
    const events = db.prepare(`SELECT id,parent_id,attempt,phase,role,tool,status,code,started_at,finished_at,details FROM trace_events
      WHERE task_id=? AND session_id IS NULL AND role IN ('worker','model','pi','orchestrator','browser-qa','database','object-storage','operator','owner')
      AND phase <> 'bundle_read' ORDER BY id`).all(row.id).map(historyEvent);
    return { task: taskHistoryRow(row), result: committed(byTask.get(row.id)) ?? null, canRetry: canRetry(row), events };
  });

  function retry(request, reply, asOperator) {
    fields(request.body, ['attempt','reason']);
    const { attempt, reason } = request.body;
    if (!Number.isSafeInteger(attempt) || attempt < 1 || !['SERVICE_RESTORED','RETRY_UNCERTAIN'].includes(reason)) throw invalid();
    const taskId = request.params.taskId;
    const result = transaction(db, () => {
      if (asOperator && !operator.get(request.user.id)) throw new ApiError(403, 'OPERATOR_REQUIRED', 'An operator account is required.');
      const row = task.get(taskId);
      if (!row || (!asOperator && row.owner_id !== request.user.id)) throw notFound();
      const previous = db.prepare('SELECT event_id,reason FROM generation_retries WHERE task_id=? AND failed_attempt=?').get(taskId, attempt);
      if (previous) {
        if (previous.reason !== reason) throw new ApiError(409, 'RETRY_CONFLICT', 'This attempt already has a retry with a different reason.');
        return { taskId, retriedAttempt: attempt, eventId: previous.event_id };
      }
      if (!canRetry(row) || row.v2_run !== attempt) throw new ApiError(409, 'RETRY_NOT_AVAILABLE', 'This attempt cannot be retried.');
      if (uncertainCodes.has(row.error_code) && reason !== 'RETRY_UNCERTAIN') {
        throw new ApiError(409, 'CONFIRM_MODEL_RETRY', 'A model request may have run. Confirm the retry before incurring another potential charge.');
      }
      const active = db.prepare("SELECT owner_id FROM generation_tasks WHERE status IN ('pending','running') LIMIT 11").all();
      if (active.length >= 10 || active.some((item) => item.owner_id === row.owner_id)) {
        throw new ApiError(429, 'ACTIVE_TASK_EXISTS', 'Wait for the active generation queue to clear.');
      }
      const parent = db.prepare("SELECT id FROM trace_events WHERE task_id=? AND phase='worker' ORDER BY id DESC LIMIT 1").get(taskId)?.id;
      const eventId = trace(db, { phase: 'manual_retry', role: asOperator ? 'operator' : 'owner', status: 'retry', code: row.error_code, parent,
        taskId, attempt, actorId: request.user.id, requestId: request.id, details: { reason } });
      // Retry receipts, retirement, the audit record and requeue share this transaction.
      db.prepare('INSERT INTO generation_retries VALUES (?,?,?,?,?)').run(taskId, attempt, request.user.id, reason, eventId);
      db.prepare(`UPDATE generation_tasks SET status='pending',manual_retries=manual_retries+1,error_code=NULL,error_message=NULL,
        deadline_at=NULL,current_step=NULL,finished_at=NULL,updated_at=? WHERE id=?`).run(iso(), taskId);
      return { taskId, retriedAttempt: attempt, eventId };
    });
    return reply.code(202).send(result);
  }
  app.post(`${api}/tasks/:taskId/retry`, { onRequest: [origin, authenticated], bodyLimit: 1024 }, (request, reply) => retry(request, reply, false));
  app.post(`${admin}/tasks/:taskId/retry`, { onRequest: [origin, ...operatorRead], bodyLimit: 1024 }, (request, reply) => retry(request, reply, true));

  app.get(`${admin}/trace`, { onRequest: operatorRead }, async (request) => {
    const { kind, id, before, ...extra } = request.query;
    if (Object.keys(extra).length || !['task','game','version'].includes(kind) || typeof id !== 'string' || !uuid.test(id) ||
        (before !== undefined && (typeof before !== 'string' || !/^\d{1,15}$/.test(before)))) throw invalid('Enter a task, game or version UUID.');
    const result = kind === 'task' ? byTask.get(id) : kind === 'game' ? byGame.get(id) : byVersion.get(id);
    const taskId = kind === 'task' ? id : result?.source_task_id;
    const row = taskId ? task.get(taskId) : null;
    if (!row && !result) throw notFound();
    const reservation = row && db.prepare("SELECT payload FROM generation_checkpoints WHERE task_id=? AND stage='stable_ids'").get(row.id);
    const target = committed(result) ?? (reservation ? { ...JSON.parse(reservation.payload).data, status: 'staging' } : null);
    const events = db.prepare(`SELECT * FROM trace_events WHERE (task_id=? OR ${kind === 'version' ? 'version_id' : 'game_id'}=?)
      AND id<? ORDER BY id DESC LIMIT 101`).all(taskId ?? null, (kind === 'version' ? target?.versionId : target?.gameId) ?? null, before ? Number(before) : Number.MAX_SAFE_INTEGER);
    const page = events.slice(0, 100);
    const checkpoints = row ? db.prepare(`SELECT ${checkpointFields} FROM generation_checkpoints WHERE task_id=? ORDER BY event_id`).all(row.id) : [];
    const retiredCheckpoints = row ? db.prepare(`SELECT ${checkpointFields} FROM retired_generation_checkpoints WHERE task_id=? ORDER BY event_id`).all(row.id) : [];
    return { task: row ? taskHistoryRow(row) : null, target, checkpoints, retiredCheckpoints, canRetry: Boolean(row && canRetry(row)),
      nextBefore: events.length > page.length ? page.at(-1).id : null,
      events: page.reverse().map(({ details, ...event }) => ({ ...event, details: details ? JSON.parse(details) : null })) };
  });

  app.get(`${admin}/tasks/:taskId/candidates/:stage`, { onRequest: operatorRead }, async (request, reply) => {
    const { taskId, stage } = request.params;
    if (!/^(code|qa)_[0-2]$/.test(stage)) throw notFound();
    const row = db.prepare('SELECT payload FROM generation_checkpoints WHERE task_id=? AND stage=?').get(taskId, stage);
    if (!row) throw notFound();
    const { data, issue, privateFrames, evidence } = JSON.parse(row.payload);
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox; frame-ancestors 'none'");
    if (stage.startsWith('code')) return { modules: data?.modules ?? [], issue };
    // Failed replays store their report in the evidence rather than the successful result.
    return { report: evidence?.report ?? data?.report, frames: privateFrames ?? data?.images ?? [], issue };
  });
  return { operatorRead };
}
