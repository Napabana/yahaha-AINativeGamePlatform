import { randomUUID } from 'node:crypto';
import { ApiError, fields, invalid, iso, notFound, sha256, transaction } from './http.js';
import { modelConfigured } from './model.js';
import { trace } from './trace.js';
import { spritePattern, uuid } from './web/scene-contract.js';
import { bundlePath } from './bundles.js';

const api = '/api/v1';
const work = `${api}/owner/games`;
const conflict = () => new ApiError(409, 'VERSION_CONFLICT', 'The work changed. Refresh before choosing a version again.');
const unavailable = () => new ApiError(409, 'SOURCE_UNAVAILABLE', 'This version has no editable generation inputs.');
export const parseText = (value, min, max) => {
  if (typeof value !== 'string') throw invalid();
  const clean = value.trim();
  if ([...clean].length < min || [...clean].length > max) throw invalid(`Use ${min} to ${max} characters.`);
  return clean;
};
const id = (value) => {
  if (typeof value !== 'string' || !uuid.test(value)) throw invalid('Select a valid version.');
  return value;
};

export function idempotency(db, request, operation, body) {
  const key = request.headers['idempotency-key'];
  if (typeof key !== 'string' || !/^[A-Za-z0-9._-]{16,128}$/.test(key)) throw invalid('Provide a valid Idempotency-Key.');
  const owner = request.user.id;
  const hash = sha256(JSON.stringify(body));
  return {
    key,
    replay() {
      const prior = db.prepare('SELECT request_hash,response_json,status_code FROM idempotency_keys WHERE owner_id=? AND operation=? AND key=? AND expires_at>?')
        .get(owner, operation, key, iso());
      if (!prior) return null;
      if (prior.request_hash !== hash) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'This key belongs to a different request.');
      return { status: prior.status_code, body: JSON.parse(prior.response_json) };
    },
    store(status, body) {
      db.prepare('DELETE FROM idempotency_keys WHERE owner_id=? AND operation=? AND key=? AND expires_at<=?').run(owner, operation, key, iso());
      db.prepare('INSERT INTO idempotency_keys(owner_id,operation,key,request_hash,response_json,status_code,expires_at) VALUES (?,?,?,?,?,?,?)')
        .run(owner, operation, key, hash, JSON.stringify(body), status, iso(Date.now() + 86_400_000));
      return { status, body };
    },
  };
}

export function registerLifecycle(app, { db, bundle, storage, model, origin, authenticated, checkReady, queue, attachments, validateAssets }) {
  const read = { onRequest: authenticated };
  const write = { onRequest: [origin, authenticated], bodyLimit: 16_384 };
  const gameSQL = `SELECT g.*,coalesce(l.revision,0) AS revision,l.archived_at,l.archived_version_id,coalesce(l.remix_allowed,0) AS remix_allowed
    FROM games g LEFT JOIN game_lifecycle l ON l.game_id=g.id`;
  const find = db.prepare(`${gameSQL} WHERE g.id=? AND g.owner_id=?`);
  const publicSource = db.prepare(`${gameSQL} WHERE g.id=? AND g.status='published' AND l.archived_at IS NULL AND l.remix_allowed=1`);
  const version = db.prepare('SELECT * FROM game_version_details WHERE game_id=? AND version_id=?');
  const own = (request) => {
    const game = find.get(request.params.gameId, request.user.id);
    if (!game) throw notFound();
    return game;
  };
  const selected = (gameId, versionId) => {
    const row = version.get(gameId, versionId);
    if (!row) throw notFound();
    return row;
  };
  const preview = (gameId, versionId) => `/api/v1/owner/games/${gameId}/versions/${versionId}/bundle/`;
  const provenance = db.prepare('SELECT source_game_id AS gameId,source_version_id AS versionId,kind,instruction FROM game_derivations WHERE task_id=?');
  const state = (g) => ({ id: g.id, title: g.title, revision: g.revision, status: g.archived_at ? 'archived' : g.status,
    currentVersionId: g.current_version_id, archivedVersionId: g.archived_version_id, archivedAt: g.archived_at,
    remixAllowed: Boolean(g.remix_allowed), publishedAt: g.published_at });
  app.get(work, read, async (request) => {
    const { after = '', ...extra } = request.query;
    if (Object.keys(extra).length || (after && !uuid.test(after))) throw invalid();
    const rows = db.prepare(`${gameSQL} WHERE g.owner_id=? AND g.id>? ORDER BY g.id LIMIT 31`).all(request.user.id, after);
    return { items: rows.slice(0, 30).map(state), nextCursor: rows.length > 30 ? rows[29].id : null };
  });
  app.get(`${work}/:gameId`, read, async (request) => {
    const game = own(request);
    const { before, ...extra } = request.query;
    const cutoff = before === undefined ? Number.MAX_SAFE_INTEGER : Number(before);
    if (Object.keys(extra).length || !Number.isSafeInteger(cutoff) || cutoff < 1) throw invalid();
    const rows = db.prepare('SELECT * FROM game_version_details WHERE game_id=? AND version_no<? ORDER BY version_no DESC LIMIT 31').all(game.id, cutoff);
    const versions = rows.slice(0, 30).map((v) => ({ id: v.version_id, number: v.version_no, title: v.title, createdAt: v.created_at,
      taskId: v.source_task_id, canEdit: Boolean(v.source_task_id), provenance: provenance.get(v.source_task_id) ?? null,
      previewUrl: `/works/${game.id}/versions/${v.version_id}` }));
    const audit = db.prepare(`SELECT phase,version_id AS versionId,finished_at AS at,actor_id AS actorId,details FROM trace_events
      WHERE game_id=? AND role='publish' AND status='succeeded' ORDER BY id DESC LIMIT 30`).all(game.id);
    return { ...state(game), versions, nextBefore: rows.length > 30 ? rows[29].version_no : null,
      events: audit.map(({ details, ...event }) => ({ ...event, details: details ? JSON.parse(details) : null })) };
  });
  const taskInput = db.prepare('SELECT prompt FROM generation_tasks WHERE id=? AND owner_id=?');
  app.get(`${work}/:gameId/versions/:versionId/input`, read, async (request) => {
    const game = own(request);
    const row = selected(game.id, request.params.versionId);
    const inputs = taskInput.get(row.source_task_id, game.owner_id);
    if (!inputs) throw unavailable();
    const list = (table) => db.prepare(`SELECT artifact_id AS artifactId,usage FROM ${table} WHERE task_id=? AND owner_id=? ORDER BY artifact_id`)
      .all(row.source_task_id, game.owner_id);
    return { ...inputs, assets: list('task_assets'), references: list('task_references'), provenance: provenance.get(row.source_task_id) ?? null };
  });
  app.get(`${work}/:gameId/versions/:versionId/preview`, read, async (request) => {
    const game = own(request);
    const row = selected(game.id, request.params.versionId);
    const bundleBaseUrl = preview(game.id, row.version_id);
    return { gameId: game.id, versionId: row.version_id, title: row.title, bundleBaseUrl, manifestUrl: `${bundleBaseUrl}manifest.json` };
  });
  const verify = (gameId, versionId) => bundle.verifyPublish(gameId, versionId, AbortSignal.timeout(18_000));
  const send = (reply, result) => {
    if (result.status === 202) reply.header('Location', `${api}/tasks/${result.body.taskId}`);
    return reply.code(result.status).send(result.body);
  };

  async function change(request, reply, action) {
    const body = request.body;
    const publishing = action === 'publish';
    const restoring = action === 'restore';
    const archiving = action === 'archive';
    const permission = action === 'remix-permission';
    const legacy = publishing && body && Object.keys(body).length === 1 && Object.hasOwn(body, 'versionId');
    fields(body, legacy ? ['versionId'] : publishing ? ['versionId','expectedVersionId','revision'] : restoring ? ['versionId','revision'] :
      archiving ? ['confirm','revision'] : ['allowed','revision']);
    const game = own(request);
    const target = publishing || restoring ? selected(game.id, id(body.versionId)) : null;
    if (!legacy && (!Number.isSafeInteger(body.revision) || body.revision < 0)) throw invalid();
    if (publishing && !legacy && body.expectedVersionId !== null) id(body.expectedVersionId);
    if (archiving && body.confirm !== true || permission && typeof body.allowed !== 'boolean') throw invalid('Confirm the requested change.');
    const key = idempotency(db, request, action, { gameId: game.id, ...body });
    const previous = key.replay();
    if (previous) return send(reply, previous);
    const audit = { gameId: game.id, versionId: target?.version_id ?? game.current_version_id, taskId: target?.source_task_id,
      actorId: request.user.id, requestId: request.id, phase: action, role: 'publish' };

    function inspect(fresh) {
      if (legacy) {
        // Older Create clients can publish the original draft, or repeat the same selection.
        if (fresh.archived_at || (fresh.current_version_id ? fresh.current_version_id !== target.version_id : fresh.revision !== 0 || target.version_no !== 1)) throw conflict();
      } else if (fresh.revision !== body.revision || publishing && fresh.current_version_id !== body.expectedVersionId) throw conflict();
      if (publishing && fresh.archived_at || restoring && !fresh.archived_at || permission && fresh.archived_at) throw conflict();
      if (publishing) return fresh.current_version_id === target.version_id;
      if (archiving) return Boolean(fresh.archived_at);
      if (permission) return Boolean(fresh.remix_allowed) === body.allowed;
      return false;
    }
    const noop = inspect(game);
    if (target && !noop) {
      try { await verify(game.id, target.version_id); }
      catch (error) {
        trace(db, { ...audit, status: 'failed', code: error instanceof ApiError ? error.code : 'STORE_FAILED' });
        throw error;
      }
    }
    const result = transaction(db, () => {
      const replay = key.replay();
      if (replay) return replay;
      const fresh = own(request);
      if (!inspect(fresh)) {
        const now = iso();
        db.prepare('INSERT OR IGNORE INTO game_lifecycle(game_id) VALUES (?)').run(game.id);
        if (target) {
          db.prepare("UPDATE game_versions SET status='published' WHERE id=? AND status='draft'").run(target.version_id);
          db.prepare(`UPDATE games SET status='published',current_version_id=?,published_at=?,title=?,description=?,tags_json=? WHERE id=?`)
            .run(target.version_id, now, target.title, target.description, target.tags_json, game.id);
          db.prepare('INSERT OR IGNORE INTO publish_records VALUES (?,?,?,?)').run(game.id, target.version_id, game.owner_id, now);
          db.prepare('UPDATE game_lifecycle SET revision=revision+1,archived_at=NULL,archived_version_id=NULL WHERE game_id=?').run(game.id);
        } else if (archiving) {
          const last = fresh.current_version_id ?? db.prepare('SELECT id FROM game_versions WHERE game_id=? ORDER BY version_no DESC LIMIT 1').get(game.id)?.id ?? null;
          db.prepare("UPDATE games SET status='draft',current_version_id=NULL,published_at=NULL WHERE id=?").run(game.id);
          db.prepare('UPDATE game_lifecycle SET revision=revision+1,archived_at=?,archived_version_id=? WHERE game_id=?').run(now, last, game.id);
          audit.versionId = last;
        } else {
          db.prepare('UPDATE game_lifecycle SET revision=revision+1,remix_allowed=? WHERE game_id=?').run(Number(body.allowed), game.id);
        }
        trace(db, { ...audit, status: 'succeeded', details: { previousVersionId: fresh.current_version_id,
          previousRevision: fresh.revision, ...(permission && { remixAllowed: body.allowed }) } });
      }
      const updated = own(request);
      return key.store(200, target ? { gameId: game.id, versionId: target.version_id, status: 'published',
        publishedAt: updated.published_at, playUrl: `/play/${game.id}`, ...(!legacy && { revision: updated.revision }) } : state(updated));
    });
    return send(reply, result);
  }
  app.post(`${api}/games/:gameId/publish`, write, (req, reply) => change(req, reply, 'publish'));
  for (const action of ['archive','restore','remix-permission']) {
    app.post(`${work}/:gameId/${action}`, write, (req, reply) => change(req, reply, action));
  }

  async function ready(request, reply) {
    if (!(await checkReady(request, reply))) return false;
    if (!modelConfigured(model)) throw new ApiError(503, 'MODEL_UNAVAILABLE', 'Company game generation is not configured.');
    return true;
  }
  const link = (taskId, gameId, sourceVersionId, kind, instruction) =>
    db.prepare('INSERT INTO game_derivations VALUES (?,?,?,?,?)').run(taskId, gameId, sourceVersionId, kind, instruction);
  app.post(`${work}/:gameId/edit`, write, async (request, reply) => {
    fields(request.body, ['versionId','prompt','assets','references','instruction']);
    const game = own(request);
    const versionId = id(request.body.versionId);
    const original = selected(game.id, versionId);
    if (!taskInput.get(original.source_task_id, game.owner_id)) throw unavailable();
    const prompt = parseText(request.body.prompt, 5, 2000);
    const instruction = parseText(request.body.instruction, 1, 1000);
    const assets = attachments(request.body.assets, 3);
    const references = attachments(request.body.references, 2);
    const key = idempotency(db, request, 'edit', { gameId: game.id, versionId, prompt, instruction, assets, references });
    const previous = key.replay();
    if (previous) return send(reply, previous);
    if (game.archived_at) throw conflict();
    validateAssets(game.owner_id, assets, references);
    if (!(await ready(request, reply))) return reply;
    return send(reply, transaction(db, () => {
      const replay = key.replay();
      if (replay) return replay;
      if (own(request).archived_at) throw conflict();
      const task = queue(request, reply, { prompt, assets, references });
      link(task.taskId, game.id, versionId, 'edit', instruction);
      return key.store(202, task);
    }));
  });

  app.post(`${api}/games/:gameId/remix`, write, async (request, reply) => {
    fields(request.body, ['versionId','instruction']);
    const versionId = id(request.body.versionId);
    const instruction = parseText(request.body.instruction, 1, 1000);
    const gameId = request.params.gameId;
    const owner = request.user.id;
    const key = idempotency(db, request, 'remix', { gameId, versionId, instruction });
    const previous = key.replay();
    if (previous) return send(reply, previous);
    function allowed() {
      const source = publicSource.get(gameId);
      if (source?.current_version_id !== versionId || selected(gameId, versionId).status !== 'published') throw notFound();
      return source;
    }
    const source = allowed();
    if (!(await ready(request, reply))) return reply;
    // Read only already-public, verified rendering images. Private attachments, prompts and test artifacts stay with the original.
    const signal = AbortSignal.timeout(18_000);
    const { value } = await bundle.manifest(gameId, versionId, signal);
    const files = value.files.filter((file) => spritePattern.test(file.path) && bundlePath(file.path, false));
    if (files.length > 3) throw unavailable();
    const copies = [];
    for (const file of files) {
      const artifactId = randomUUID();
      const storageKey = `uploads/${owner}/${artifactId}/image.png`;
      const bytes = await bundle.file(versionId, file, signal);
      // PNG header dimensions come from the verified, normalized image bytes.
      if (bytes.length < 24) throw unavailable();
      const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
      copies.push({ artifactId, storageKey, width, height, size: file.size, sha: file.sha256, bytes });
    }
    if (allowed().revision !== source.revision) throw conflict();
    try {
      for (const copy of copies) {
        if (await storage.putObject(copy.storageKey, 'image/png', copy.bytes, signal) === false) throw conflict();
      }
      const outcome = transaction(db, () => {
        const replay = key.replay();
        if (replay) return { result: replay, committed: false };
        if (allowed().revision !== source.revision) throw conflict();
        const now = iso();
        const insert = db.prepare(`INSERT INTO artifacts(id,owner_id,kind,status,bucket,storage_key,original_mime,original_size,
          original_sha256,mime_type,size,sha256,width,height,created_at,expires_at) VALUES (?,?,'upload','ready',?,?,'image/png',?,?,'image/png',?,?,?,?,?,?)`);
        for (const c of copies) insert.run(c.artifactId, owner, storage.bucket, c.storageKey, c.size, c.sha, c.size, c.sha, c.width, c.height, now, now);
        const assets = copies.map(({ artifactId }, index) => ({ artifactId, usage: `Public rendering image ${index + 1} from the source game` }));
        const prompt = `Create an independent remix of ${value.title}. Public game description: ${value.description}`;
        const task = queue(request, reply, { prompt, assets, references: [] });
        link(task.taskId, gameId, versionId, 'remix', instruction);
        return { result: key.store(202, task), committed: true };
      });
      if (!outcome.committed) await cleanCopies();
      return send(reply, outcome.result);
    } catch (error) {
      await cleanCopies();
      throw error;
    }
    async function cleanCopies() {
      await Promise.allSettled(copies.map((copy) => storage.deleteObject(copy.storageKey)));
    }
  });
}
