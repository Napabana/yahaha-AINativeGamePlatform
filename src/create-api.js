import { createHmac, randomUUID } from 'node:crypto';
import { ApiError, fields, invalid, iso, notFound, sha256, transaction } from './http.js';
import { modelConfigured } from './model.js';
import { uuid } from './web/scene-contract.js';
import { jsMime, runtimeV2 } from './web/v2-contract.js';
import { bundlePath } from './bundles.js';
import { taskHistoryRow, trace } from './trace.js';
import { idempotency, parseText, registerLifecycle } from './game-lifecycle.js';
import { registerTaskInputs, taskProgress } from './task-inputs.js';

const api = '/api/v1';
const taskNotReady = () => new ApiError(409, 'TASK_NOT_READY', 'Wait for generation to finish successfully.');
function descriptor(row, previewTask) {
  const base = previewTask ? `${api}/preview/tasks/${previewTask}` : `${api}/games/${row.game_id}`;
  const bundleBaseUrl = `${base}/versions/${row.version_id}/bundle/`;
  return { gameId: row.game_id, versionId: row.version_id, title: row.title, bundleBaseUrl, manifestUrl: `${bundleBaseUrl}manifest.json` };
}
export function registerCreate(app, { db, bundle, storage, model, authenticated, origin, checkReady, manifestKey }) {
  const read = { onRequest: authenticated };
  const write = { onRequest: [origin, authenticated], bodyLimit: 16384 };
  const findTask = db.prepare('SELECT * FROM generation_tasks WHERE id=? AND owner_id=?');
  const findResult = db.prepare('SELECT * FROM game_version_details WHERE source_task_id=?');
  const current = db.prepare(`SELECT g.id AS game_id,g.current_version_id AS version_id,g.title,coalesce(l.revision,0) AS revision
    FROM games g JOIN game_versions v ON v.game_id=g.id AND v.id=g.current_version_id
    LEFT JOIN game_lifecycle l ON l.game_id=g.id WHERE g.id=? AND g.status='published' AND v.status='published' AND l.archived_at IS NULL`);
  const findOwnedVersion = db.prepare(`SELECT v.* FROM game_version_details v JOIN games g ON g.id=v.game_id
    WHERE g.owner_id=? AND v.game_id=? AND v.version_id=?`);
  const send = (reply, result) => {
    if (result.status === 202) reply.header('Location', `${api}/tasks/${result.body.taskId}`);
    return reply.code(result.status).send(result.body);
  };
  const ownedTask = (request) => {
    const row = findTask.get(request.params.taskId, request.user.id);
    if (!row) throw notFound();
    return row;
  };
  const findImage = db.prepare('SELECT status FROM artifacts WHERE id=? AND owner_id=?');
  const findReference = db.prepare('SELECT status,original_mime FROM create_references WHERE id=? AND owner_id=?');
  function validateAssets(owner, assets, references) {
    const ids = [...assets, ...references].map(({ artifactId }) => artifactId);
    if (new Set(ids).size !== ids.length) throw invalid('Each file can be attached once.');
    function confirmed(row) {
      if (!row) throw notFound();
      if (row.status !== 'ready') throw new ApiError(409, 'UPLOAD_NOT_READY', 'Complete each upload before generating.');
      return row;
    }
    for (const { artifactId } of assets) confirmed(findImage.get(artifactId, owner));
    const kinds = new Set();
    for (const { artifactId } of references) {
      const row = confirmed(findReference.get(artifactId, owner));
      const kind = row.original_mime === 'video/mp4' ? 'footage' : 'rules';
      if (kinds.has(kind)) throw invalid('Attach at most one rules file and one MP4.');
      kinds.add(kind);
    }
  }
  function attachments(list, max) {
    if (!Array.isArray(list) || list.length > max) throw invalid('Too many attachments.');
    return list.map((asset) => {
      fields(asset, ['artifactId','usage']);
      if (typeof asset.artifactId !== 'string' || !uuid.test(asset.artifactId)) throw invalid();
      return { artifactId: asset.artifactId, usage: parseText(asset.usage, 1, 120) };
    }).sort((a, b) => a.artifactId.localeCompare(b.artifactId));
  }
  function queue(request, reply, { prompt, assets, references, sourceTaskId }) {
    const owner = request.user.id;
    if (sourceTaskId && !findTask.get(sourceTaskId, owner)) throw notFound();
    validateAssets(owner, assets, references);
    const active = db.prepare("SELECT owner_id FROM generation_tasks WHERE status IN ('pending','running')").all();
    if (active.some(({ owner_id }) => owner_id === owner) || active.length >= 10) {
      reply.header('Retry-After', '10');
      if (active.some(({ owner_id }) => owner_id === owner)) throw new ApiError(429, 'ACTIVE_TASK_EXISTS', 'Wait for your current generation to finish.');
      throw new ApiError(429, 'QUEUE_FULL', 'The generation queue is full. Try again shortly.');
    }
    const taskId = randomUUID();
    const now = iso();
    db.prepare("INSERT INTO generation_tasks(id,owner_id,prompt,status,created_at,updated_at,v2_run,multimodal) VALUES (?,?,?,'pending',?,?,0,?)")
      .run(taskId, owner, prompt, now, now, Number(assets.length + references.length > 0));
    const add = db.prepare('INSERT INTO task_assets VALUES (?,?,?,?)');
    const addReference = db.prepare('INSERT INTO task_references VALUES (?,?,?,?)');
    for (const asset of assets) add.run(taskId, asset.artifactId, owner, asset.usage);
    for (const reference of references) addReference.run(taskId, reference.artifactId, owner, reference.usage);
    if (sourceTaskId) db.prepare('INSERT INTO create_input_revisions VALUES (?,?)').run(taskId, sourceTaskId);
    trace(db, { taskId, requestId: request.id, actorId: owner, phase: 'task_created', role: 'owner', status: 'succeeded' });
    return { taskId, status: 'pending' };
  }
  registerTaskInputs(app, { db, storage, authenticated, ownedTask });
  registerLifecycle(app, { db, bundle, storage, model, origin, authenticated, checkReady, queue, attachments, validateAssets });
  app.post(`${api}/tasks`, write, async (request, reply) => {
    const hasReferences = !!request.body && Object.hasOwn(request.body, 'references');
    const hasSource = !!request.body && Object.hasOwn(request.body, 'sourceTaskId');
    fields(request.body, ['prompt','assets', ...(hasReferences ? ['references'] : []), ...(hasSource ? ['sourceTaskId'] : [])]);
    const prompt = parseText(request.body.prompt, 5, 2000);
    const assets = attachments(request.body.assets, 3);
    const references = hasReferences ? attachments(request.body.references, 2) : [];
    const sourceTaskId = hasSource ? request.body.sourceTaskId : undefined;
    if (hasSource) {
      if (typeof sourceTaskId !== 'string' || !uuid.test(sourceTaskId)) throw invalid();
      if (!findTask.get(sourceTaskId, request.user.id)) throw notFound();
    }
    const key = idempotency(db, request, 'create-task', { prompt, assets, ...(references.length && { references }), ...(hasSource && { sourceTaskId }) });
    const prior = key.replay();
    if (prior) return send(reply, prior);
    validateAssets(request.user.id, assets, references);
    if (!(await checkReady(request, reply))) return reply;
    if (!modelConfigured(model)) throw new ApiError(503, 'MODEL_UNAVAILABLE', 'Company game generation is not configured.');
    return send(reply, transaction(db, () => key.replay() ?? key.store(202, queue(request, reply, { prompt, assets, references, sourceTaskId }))));
  });
  app.get(`${api}/tasks/:taskId`, read, async (request) => {
    const row = ownedTask(request);
    const version = row.status === 'succeeded' && findResult.get(row.id);
    return { ...taskHistoryRow(row), ...taskProgress(db, row, { includePlanningNotes: true }),
      result: version ? { gameId: version.game_id, versionId: version.version_id, previewUrl: `/create/tasks/${row.id}/preview` } : null };
  });
  app.get(`${api}/tasks/:taskId/steps`, read, async (request) => ({ steps: db.prepare(`SELECT run_attempt AS runAttempt,seq,role,status,summary,
    started_at AS startedAt,finished_at AS finishedAt,error_code AS errorCode FROM agent_steps WHERE task_id=? ORDER BY run_attempt,seq`).all(ownedTask(request).id) }));
  function preview(request) {
    const task = ownedTask(request);
    if (task.status !== 'succeeded') throw taskNotReady();
    const row = findResult.get(task.id);
    if (!row) throw notFound();
    return row;
  }
  app.get(`${api}/tasks/:taskId/preview`, read, async (request) => descriptor(preview(request), request.params.taskId));
  app.get(`${api}/games/:gameId/play`, async (request) => {
    const row = current.get(request.params.gameId);
    if (!row) throw notFound();
    return descriptor(row);
  });
  async function serve(request, reply, row, privateAccess = false) {
    const { versionId, '*': path } = request.params;
    if (!row || row.version_id !== versionId || !bundlePath(path, privateAccess)) throw notFound();
    if (!request.raw.url.split('?')[0].endsWith(`/bundle/${path}`)) throw notFound();
    try {
      const { bytes, value } = await bundle.manifest(row.game_id, versionId);
      const expected = value.files.find((file) => file.path === path);
      if (path !== 'manifest.json' && !expected) throw notFound();
      let data = expected ? await bundle.file(versionId, expected) : bytes;
      if (!expected && !privateAccess && value.runtime === runtimeV2) {
        const { signature, ...unsigned } = value;
        unsigned.files = value.files.filter((file) => bundlePath(file.path, false));
        const publicSignature = createHmac('sha256', Buffer.from(manifestKey, 'hex')).update(JSON.stringify(unsigned)).digest('base64url');
        data = Buffer.from(JSON.stringify({ ...unsigned, signature: publicSignature }));
      }
      if (!privateAccess) {
        const fresh = current.get(row.game_id);
        if (fresh?.version_id !== versionId || fresh.revision !== row.revision) throw notFound();
      }
      const executable = expected?.mimeType === jsMime;
      if (executable) reply.header('Content-Disposition', 'attachment');
      reply.header('Cross-Origin-Resource-Policy', 'same-origin');
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Content-Security-Policy', "default-src 'none'; sandbox; frame-ancestors 'none'");
      const mime = executable ? 'application/octet-stream' : expected?.mimeType ?? 'application/json';
      request.bundleTraceDigest = sha256(data);
      console.log(JSON.stringify({ event: 'bundle_read', requestId: request.id, versionId, path }));
      return reply.type(mime).header('Content-Length', data.length).send(data);
    } catch (error) {
      if (error.status === 502) {
        request.bundleTraceError = error.code;
        console.error(JSON.stringify({ event: 'bundle_read_failed', requestId: request.id, versionId, code: error.code }));
      }
      throw error;
    }
  }
  app.get(`${api}/preview/tasks/:taskId/versions/:versionId/bundle/*`, read, async (request, reply) => serve(request, reply, preview(request), true));
  app.get(`${api}/owner/games/:gameId/versions/:versionId/bundle/*`, read, async (request, reply) => {
    const { gameId, versionId } = request.params;
    return serve(request, reply, findOwnedVersion.get(request.user.id, gameId, versionId), true);
  });
  app.get(`${api}/games/:gameId/versions/:versionId/bundle/*`, async (request, reply) => serve(request, reply, current.get(request.params.gameId)));
}
