import { privateResultAllowed } from './create-output-privacy.js';
import { iso, sha256 } from './http.js';
import { GenerationError } from './model.js';
import { qaInfrastructureErrors } from './v2-queue.js';

export const fingerprint = (value) => sha256(JSON.stringify(value));
export const checkpointRevision = 1;
export const checkpointError = () => new GenerationError('CHECKPOINT_INVALID', 'Stored generation data no longer matches this task.');

export function trace(db, { taskId = null, gameId = null, versionId = null, attempt = null, parent = null,
  phase, role, tool = null, status = 'running', code = null, requestId = null, sessionId = null, actorId = null,
  input = null, output = null, details = null }) {
  const now = iso();
  return Number(db.prepare(`INSERT INTO trace_events(parent_id,task_id,game_id,version_id,attempt,phase,role,tool,status,code,
    request_id,session_id,actor_id,input_sha,output_sha,details,started_at,finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(parent, taskId, gameId, versionId, attempt, phase, role, tool, status, code,
      requestId, sessionId, actorId, input, output, details === null ? null : JSON.stringify(details), now, status === 'running' ? null : now).lastInsertRowid);
}

export function finishTrace(db, id, status, { code = null, output = null, details = null } = {}) {
  db.prepare("UPDATE trace_events SET status=?,code=?,output_sha=?,details=?,finished_at=? WHERE id=? AND status='running'")
    .run(status, code, output, details === null ? null : JSON.stringify(details), iso(), id);
}

export function checkpoint(db, taskId, stage, input, validate, { legacyInput, legacyInputs = [], limit = Infinity } = {}) {
  const row = db.prepare(`SELECT c.*, e.task_id AS event_task, e.phase AS event_phase, e.attempt AS event_attempt,
    e.input_sha AS event_input, e.output_sha AS event_output, e.status AS event_status
    FROM generation_checkpoints c LEFT JOIN trace_events e ON e.id=c.event_id WHERE c.task_id=? AND c.stage=?`).get(taskId, stage);
  if (!row) return null;
  try {
    if (row.revision !== checkpointRevision || ![input, legacyInput, ...legacyInputs].includes(row.input_sha) ||
        Buffer.byteLength(row.payload) > limit || sha256(row.payload) !== row.output_sha ||
        row.event_task !== taskId || row.event_phase !== stage || row.event_attempt !== row.attempt ||
        row.event_input !== row.input_sha || row.event_output !== row.output_sha || !['succeeded','failed'].includes(row.event_status)) throw checkpointError();
    const value = JSON.parse(row.payload);
    if (!validate(value) || !privateResultAllowed(db, taskId, stage, value.data)) throw checkpointError();
    return { value, row };
  } catch { throw checkpointError(); }
}

export function saveCheckpoint(db, task, stage, input, value, eventId, { limit = Infinity } = {}) {
  const payload = JSON.stringify(value);
  if (Buffer.byteLength(payload) > limit || !privateResultAllowed(db, task.id, stage, value.data)) throw checkpointError();
  const hash = sha256(payload);
  db.prepare(`INSERT INTO generation_checkpoints(task_id,stage,revision,attempt,input_sha,output_sha,payload,event_id,completed_at)
    VALUES ($task_id,$stage,$revision,$attempt,$input_sha,$output_sha,$payload,$event_id,$completed_at)`)
    .run({ $task_id: task.id, $stage: stage, $revision: checkpointRevision, $attempt: task.v2_run, $input_sha: input,
      $output_sha: hash, $payload: payload, $event_id: eventId, $completed_at: iso() });
  return hash;
}

export function taskHistoryRow(row) {
  return { id: row.id, status: row.status, attempt: row.v2_run ?? row.attempt, currentStep: row.current_step,
    createdAt: row.created_at, updatedAt: row.updated_at, finishedAt: row.finished_at,
    error: row.error_code ? { code: row.error_code, message: row.error_message } : null };
}

export const uncertainCodes = new Set(['MODEL_UNCERTAIN']);
export const retryableCodes = new Set([...uncertainCodes, ...qaInfrastructureErrors, 'MODEL_FAILED', 'PLAN_INVALID', 'PERCEPTION_INVALID',
  'STORE_FAILED', 'WORKER_INTERRUPTED', 'TASK_TIMEOUT', 'ACCOUNT_TOKEN_BUDGET', 'QA_REQUEST_INVALID']);
export const maxV2Runs = 8;
export const maxManualRetries = 2;
export const canRetry = (task) => task.status === 'failed' && task.v2_run > 0 && task.v2_run < maxV2Runs &&
  task.manual_retries < maxManualRetries && retryableCodes.has(task.error_code);
