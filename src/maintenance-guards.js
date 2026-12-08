import { ApiError, iso, notFound, transaction } from './http.js';
import { trace } from './trace.js';

const publicPrefix = '/api/v1/games/:gameId';
const publicBundle = `${publicPrefix}/versions/:versionId/bundle/*`;
const publicRoutes = new Set([publicPrefix, `${publicPrefix}/play`, `${publicPrefix}/provenance`, `${publicPrefix}/remix/source`,
  publicBundle, `${publicPrefix}/play-session`, `${publicPrefix}/remix`, '/remix/:gameId', '/play/:gameId',
  '/games/:gameId', `${publicPrefix}/like`, `${publicPrefix}/favorite`]);
const ownerPrefix = '/api/v1/owner/games/:gameId';
const privateRoutes = new Set(['/api/v1/preview/tasks/:taskId/versions/:versionId/bundle/*', '/api/v1/tasks/:taskId/preview',
  `${ownerPrefix}/versions/:versionId/bundle/*`, `${ownerPrefix}/versions/:versionId/preview`,
  '/create/tasks/:taskId/preview', '/works/:gameId/versions/:versionId', '/works/:gameId/edit/:versionId']);
const ownerWrites = new Set([`${publicPrefix}/publish`, `${ownerPrefix}/restore`, `${ownerPrefix}/archive`, `${ownerPrefix}/edit`]);

export function registerMaintenanceGuards(app, db) {
  const restricted = db.prepare('SELECT 1 FROM admin_restricted_versions WHERE version_id=?');
  const held = db.prepare('SELECT 1 FROM admin_game_holds WHERE game_id=?');
  const current = db.prepare('SELECT owner_id,current_version_id FROM games WHERE id=?');
  const visible = db.prepare('SELECT version_id FROM public_game_versions WHERE game_id=?');
  const versionStatus = db.prepare('SELECT game_id,source_task_id FROM game_version_details WHERE version_id=?');
  const taskVersion = db.prepare('SELECT version_id FROM game_version_details WHERE source_task_id=?');
  const activeRead = new WeakMap();
  const uploadLimit = db.prepare('SELECT upload_bytes FROM admin_user_policy WHERE user_id=?');
  const upload = db.prepare(`SELECT original_size FROM artifacts WHERE id=? AND owner_id=?
    UNION ALL SELECT original_size FROM create_references WHERE id=? AND owner_id=? LIMIT 1`);

  function blocked(request, gameId, versionId, stage) {
    trace(db, { phase:'availability_denied', role:'moderation', status:'failed', code:'MODERATION_RESTRICTED',
      gameId, versionId, taskId:versionId ? versionStatus.get(versionId)?.source_task_id : null,
      actorId:request.user?.id, requestId:request.id, details:{ stage } });
    if (stage === 'publication') throw new ApiError(409,'MODERATION_RESTRICTED','This game or version is restricted.');
    throw notFound();
  }

  function checkUpload(request) {
    if (!request.routeOptions.url?.startsWith('/api/v1/uploads') || !request.user) return;
    const owner = request.user.id;
    const maximum = uploadLimit.get(owner)?.upload_bytes;
    if (maximum === undefined) return;
    const { artifactId } = request.params ?? {};
    const size = artifactId ? upload.get(artifactId, owner, artifactId, owner)?.original_size : request.body?.size;
    if (typeof size === 'number' && size > maximum) {
      throw new ApiError(429,'USER_QUOTA','The account has reached its configured upload size limit.');
    }
  }

  app.addHook('preParsing', async (request, _reply, payload) => {
    if (request.params?.artifactId) checkUpload(request);
    return payload;
  });

  app.addHook('preHandler', async (request) => {
    const route = request.routeOptions.url;
    const { gameId, versionId, taskId } = request.params ?? {};
    if (publicRoutes.has(route)) {
      const pointer = current.get(gameId)?.current_version_id;
      if (held.get(gameId) || pointer && restricted.get(pointer)) blocked(request,gameId,pointer,'public');
      const live = visible.get(gameId);
      if (route === publicBundle && live?.version_id !== versionId) throw notFound();
      if (live && ['GET','HEAD'].includes(request.method)) activeRead.set(request,{ gameId,versionId:live.version_id });
    }
    if (privateRoutes.has(route)) {
      const selected = versionId ?? (taskId ? taskVersion.get(taskId)?.version_id : null);
      if (selected && restricted.get(selected)) throw notFound();
      if (selected) activeRead.set(request,{ versionId:selected });
    }
    if (ownerWrites.has(route)) {
      const row = current.get(gameId);
      const target = request.body?.versionId;
      if (row && row.owner_id === request.user?.id) {
        if (held.get(gameId)) blocked(request,gameId,row.current_version_id,'publication');
        if (typeof target === 'string' && versionStatus.get(target)?.game_id === gameId && restricted.get(target)) {
          blocked(request,gameId,target,'publication');
        }
      }
    }
    checkUpload(request);
  });
  app.addHook('onSend', async (request, reply, payload) => {
    const checked = activeRead.get(request);
    if (!checked || reply.statusCode < 200 || reply.statusCode >= 300) return payload;
    if (checked.gameId ? visible.get(checked.gameId)?.version_id !== checked.versionId : restricted.get(checked.versionId)) {
      reply.removeHeader('Content-Length');
      reply.removeHeader('Content-Disposition');
      reply.removeHeader('Content-Type');
      throw notFound();
    }
    // The digest exists only after the route has verified storage and selected the public representation.
    if (request.routeOptions.url === publicBundle && reply.statusCode === 200 && request.bundleTraceDigest) {
      const etag = `"${request.bundleTraceDigest}"`;
      reply.header('ETag', etag).header('Cache-Control', 'public, no-cache, must-revalidate');
      const validators = request.headers['if-none-match'];
      if (typeof validators === 'string' && (validators.trim() === '*' ||
          validators.split(',').some((candidate) => candidate.trim().replace(/^W\//, '') === etag))) {
        reply.code(304).removeHeader('Content-Length');
        return null;
      }
    }
    return payload;
  });

  app.addHook('onError', async (request, _reply, error) => {
    if (error.code !== 'ARTIFACT_INTEGRITY') return;
    const { gameId, taskId, versionId } = request.params ?? {};
    const selected = versionId ?? request.body?.versionId;
    if (typeof selected !== 'string') return;
    const version = versionStatus.get(selected);
    if (!version || !(version.game_id === gameId || version.source_task_id === taskId)) return;
    transaction(db, () => {
      const at = iso();
      const change = db.prepare('INSERT OR IGNORE INTO admin_version_holds VALUES (?,?)').run(selected,at);
      if (!change.changes) return;
      db.prepare(`INSERT OR IGNORE INTO moderation_cases(task_id,version_id,kind,state,code,created_at)
        VALUES (?,?,'integrity','pending','ARTIFACT_INTEGRITY',?)`).run(version.source_task_id,selected,at);
      db.prepare(`INSERT INTO admin_audit(actor_id,action,target_id,reason,before_json,after_json,created_at)
        VALUES (NULL,'integrity-quarantine',?,'ARTIFACT_INTEGRITY','false','true',?)`).run(selected,at);
    });
  });
}
