import { ApiError, notFound, sha256 } from './http.js';
import { frameRecord, readRules, storedLimit, storedMime } from './create-media.js';
import { missingCoverage, planRejectionReasons } from './create-planning.js';
import { privateResultAllowed } from './create-output-privacy.js';
import { pngLimit } from './images.js';
import { canRetry, checkpointRevision, maxManualRetries, maxV2Runs, uncertainCodes } from './trace.js';
import { roleRecordBytes } from './v2-role-contract.js';

function stageName(phase) {
  if (/^code_\d+$/.test(phase)) return phase === 'code_0' ? 'coding' : 'repair';
  return { perception: 'perception', planner: 'planning', coverage: 'coverage', qa: 'playtest',
    plan: 'planning', stable_ids: 'packaging', staged_upload: 'packaging', draft_commit: 'packaging' }[phase.replace(/_\d+$/, '')];
}
const legacyPhase = { planner: 'planning', generator: 'coding', validator: 'playtest', repair: 'repair', artifact: 'packaging' };
const elapsed = (start, end) => {
  const duration = Date.parse(end) - Date.parse(start);
  return Number.isFinite(duration) && duration >= 0 ? duration : null;
};
const supported = new Map([
  ['$.cases: include a touch step', 'touch'],
  ['$.cases: include a win case with input', 'win'],
]);
function planningReceipt(db, taskId, event) {
  if (!event || !/^(planner|coverage)_[0-2]$/.test(event.phase) || !event.output_sha) return null;
  const sourceId = event.status === 'resumed' ? event.parent_id : event.id;
  const receipt = db.prepare(`SELECT c.payload,c.revision,c.input_sha,c.output_sha,e.status,e.code FROM generation_checkpoints c
    JOIN trace_events e ON e.id=c.event_id AND e.task_id=c.task_id AND e.phase=c.stage AND e.attempt=c.attempt
      AND e.input_sha=c.input_sha AND e.output_sha=c.output_sha AND e.role='model'
    WHERE c.task_id=? AND c.event_id=? AND c.stage=?`).get(taskId, sourceId, event.phase);
  if (!receipt || receipt.revision !== checkpointRevision || receipt.input_sha !== event.input_sha || receipt.output_sha !== event.output_sha ||
      Buffer.byteLength(receipt.payload) > roleRecordBytes(event.phase) || sha256(receipt.payload) !== receipt.output_sha) return null;
  try {
    const result = JSON.parse(receipt.payload);
    if (receipt.status === 'failed' && receipt.code === 'PLAN_INVALID' && result.issue === 'PLAN_INVALID' && result.confirmed === true) {
      return { feedback: result.feedback };
    }
    if (receipt.status === 'succeeded' && event.phase.startsWith('coverage_') && privateResultAllowed(db, taskId, event.phase, result.data)) {
      return { missingItems: missingCoverage(result.data) };
    }
  } catch { /* Invalid receipts are omitted from the owner projection. */ }
  return null;
}

function planningDiagnostics(db, row, events, stage, includeNotes) {
  const result = { evidence: [] };
  if (row.status !== 'failed' || row.error_code !== 'PLAN_INVALID') return result;
  const last = planningReceipt(db, row.id, stage);
  if (Array.isArray(last?.feedback)) result.evidence = [...new Set(last.feedback.map((message) => supported.get(message)).filter(Boolean))];
  if (!includeNotes) return result;
  const missingItems = [];
  const rejections = [];
  for (const event of [...events].reverse()) {
    const receipt = event.id === stage?.id ? last : planningReceipt(db, row.id, event);
    const reasons = planRejectionReasons(receipt?.feedback);
    if (reasons.length) rejections.push({ stage: event.phase, reasons });
    for (const item of receipt?.missingItems ?? []) {
      if (!missingItems.some(({ requirement, repair }) => requirement === item.requirement && repair === item.repair)) missingItems.push(item);
    }
  }
  if (missingItems.length || rejections.length) result.planningFailure = { missingItems, rejections };
  return result;
}

export function taskProgress(db, row, { includePlanningNotes = false } = {}) {
  const attempt = row.v2_run ?? row.attempt;
  const events = db.prepare(`SELECT id,parent_id,phase,status,code,input_sha,output_sha,started_at,finished_at FROM trace_events WHERE task_id=? AND attempt=?
    AND role IN ('model','orchestrator','browser-qa','database','object-storage') ORDER BY id DESC`).all(row.id, attempt);
  const stage = events.find((event) => stageName(event.phase));
  const legacy = !stage && db.prepare(`SELECT role,started_at,finished_at FROM agent_steps WHERE task_id=? AND run_attempt=? ORDER BY seq DESC LIMIT 1`).get(row.id, attempt);
  const phase = stage ? stageName(stage.phase) : legacyPhase[legacy?.role ?? row.current_step];
  const timing = stage?.status === 'resumed' ? null : stage ?? legacy;
  const runEnd = row.finished_at ?? (row.status === 'failed' || row.status === 'succeeded' ? row.updated_at : new Date().toISOString());
  const retryable = canRetry(row);
  return {
    phase: row.status === 'pending' ? null : phase ?? null,
    elapsedMs: elapsed(row.created_at, runEnd),
    stageElapsedMs: row.status === 'pending' ? null : elapsed(timing?.started_at, timing?.finished_at ?? runEnd),
    manualRetries: row.manual_retries,
    maxManualRetries,
    canRetry: retryable,
    retryMayCharge: uncertainCodes.has(row.error_code),
    retryUnavailable: row.status !== 'failed' || retryable ? null :
      attempt >= maxV2Runs || row.manual_retries >= maxManualRetries ? 'limit' :
      row.error_code === 'CHECKPOINT_INVALID' ? 'checkpoint' : 'unsupported',
    ...planningDiagnostics(db, row, events, stage, includePlanningNotes),
  };
}

export function registerTaskInputs(app, { db, storage, authenticated, ownedTask }) {
  const lookup = (links, files) => db.prepare(`SELECT l.artifact_id AS artifactId,l.usage,f.status,f.storage_key,f.size,f.sha256,
    f.original_mime AS mimeType,f.original_size AS originalSize,n.filename
    FROM ${links} l LEFT JOIN ${files} f ON f.id=l.artifact_id AND f.owner_id=l.owner_id
    LEFT JOIN create_input_filenames n ON n.artifact_id=l.artifact_id AND n.owner_id=l.owner_id
    WHERE l.task_id=? AND l.owner_id=? ORDER BY l.artifact_id`);
  const images = lookup('task_assets', 'artifacts');
  const references = lookup('task_references', 'create_references');
  const revision = db.prepare('SELECT source_task_id FROM create_input_revisions WHERE task_id=?');
  const derivation = db.prepare('SELECT kind,instruction FROM game_derivations WHERE task_id=?');
  const attachments = (task) => [
    ...images.all(task.id, task.owner_id).map((row) => ({ ...row, kind: 'render' })),
    ...references.all(task.id, task.owner_id).map((row) => ({ ...row, kind: row.mimeType === 'video/mp4' ? 'footage' : 'rules' })),
  ];
  const read = { onRequest: authenticated };
  const path = '/api/v1/tasks/:taskId/inputs';
  app.get(path, read, async (request, reply) => {
    const task = ownedTask(request);
    reply.header('Cross-Origin-Resource-Policy', 'same-origin');
    return { prompt: task.prompt || null, sourceTaskId: revision.get(task.id)?.source_task_id ?? null,
      revision: derivation.get(task.id) ?? null, attachments: attachments(task).map((row) => ({
        artifactId: row.artifactId, kind: row.kind, usage: row.usage, filename: row.filename,
        mimeType: row.mimeType, size: row.originalSize, reusable: row.status === 'ready',
        previewUrl: row.status === 'ready' ? `/api/v1/tasks/${task.id}/inputs/${row.artifactId}` : null,
      })) };
  });
  app.get(`${path}/:artifactId`, read, async (request, reply) => {
    const task = ownedTask(request);
    const row = attachments(task).find(({ artifactId }) => artifactId === request.params.artifactId);
    if (row?.status !== 'ready') throw notFound();
    let object;
    try {
      object = row.kind === 'render' ? await storage.readImage(row.storage_key, pngLimit) :
        await storage.readObject(row.storage_key, storedMime(row.mimeType), storedLimit(row.mimeType));
    } catch { throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'The private file is temporarily unavailable.'); }
    const unavailable = () => new ApiError(502, 'ARTIFACT_UNAVAILABLE', 'The stored file could not be read or verified.');
    if (!object?.bytes || object.corrupt || object.bytes.length !== row.size || sha256(object.bytes) !== row.sha256) throw unavailable();
    reply.header('Cross-Origin-Resource-Policy', 'same-origin');
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox; frame-ancestors 'none'");
    if (row.kind === 'render') return reply.type('image/png').send(object.bytes);
    // Structured JSON only. The UI inserts rules as text.
    try {
      if (row.kind === 'rules') return { text: readRules(object.bytes, row.mimeType) };
      const { frames, durationMs } = frameRecord(object.bytes);
      return { durationMs, frames: frames.map(({ atMs, image }) => ({ atMs, jpeg: image.toString('base64') })) };
    } catch { throw unavailable(); }
  });
}
