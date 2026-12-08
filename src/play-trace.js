import { fields, invalid, iso, notFound, transaction } from './http.js';
import { uuid } from './web/scene-contract.js';
import { trace } from './trace.js';

const api = '/api/v1/games';
const parents = { load_start: 'page_view', load_success: 'load_start', load_failed: 'load_start',
  game_start: 'load_success', runtime_failed: 'load_success', game_end: 'game_start', game_exit: 'page_view' };
const failures = new Set(['ARTIFACT_UNAVAILABLE','ARTIFACT_INTEGRITY','NOT_FOUND','LOAD_FAILED','RUNTIME_FAILED','RUNTIME_TIMEOUT',
  'MANIFEST_INVALID','FILE_VERIFICATION_FAILED','SCENE_INVALID']);
const bundleRoutes = new Set([`${api}/:gameId/versions/:versionId/bundle/*`,
  '/api/v1/preview/tasks/:taskId/versions/:versionId/bundle/*', '/api/v1/owner/games/:gameId/versions/:versionId/bundle/*']);

export function registerPlayTrace(app, { db, origin, limit, currentUser }) {
  const game = db.prepare(`SELECT g.id,g.title,v.source_task_id,v.version_no,p.version_id FROM public_game_versions p
    JOIN games g ON g.id=p.game_id JOIN game_version_details v ON v.version_id=p.version_id WHERE g.id=?`);
  const event = db.prepare('SELECT * FROM trace_events WHERE session_id=? AND phase=?');
  const publisher = db.prepare("SELECT id FROM trace_events WHERE version_id=? AND phase IN ('publish','restore') AND status='succeeded' ORDER BY id DESC LIMIT 1");
  const recent = () => iso(Date.now() - 86_400_000);
  app.post(`${api}/:gameId/play-session`, { onRequest: origin, bodyLimit: 1024 }, async (request, reply) => {
    fields(request.body, ['sessionId','retryOf']);
    const { sessionId, retryOf } = request.body;
    if (typeof sessionId !== 'string' || !uuid.test(sessionId) || (retryOf !== null && (typeof retryOf !== 'string' || !uuid.test(retryOf)))) throw invalid();
    limit(reply, 'play-session-ip', request.ip, 120, 60_000);
    return transaction(db, () => {
      const row = game.get(request.params.gameId);
      if (!row) throw notFound();
      const prior = event.get(sessionId, 'page_view');
      const actorId = currentUser(request)?.id ?? null;
      if (prior && (prior.game_id !== row.id || prior.version_id !== row.version_id || prior.started_at < recent() || prior.actor_id !== actorId)) throw notFound();
      if (!prior) {
        const previous = retryOf && (event.get(retryOf, 'load_failed') ?? event.get(retryOf, 'runtime_failed'));
        const retry = previous?.game_id === row.id && previous.started_at >= recent();
        trace(db, { phase: 'page_view', role: 'public-player', status: 'succeeded', actorId,
          parent: retry ? previous.id : publisher.get(row.version_id)?.id, sessionId, gameId: row.id,
          versionId: row.version_id, taskId: row.source_task_id, requestId: request.id, details: retry ? { retry: true } : null });
      }
      const bundleBaseUrl = `${api}/${row.id}/versions/${row.version_id}/bundle/`;
      return { gameId: row.id, versionId: row.version_id, version: row.version_no, title: row.title,
        bundleBaseUrl, manifestUrl: `${bundleBaseUrl}manifest.json` };
    });
  });
  app.post(`${api}/:gameId/play-events`, { onRequest: origin, bodyLimit: 1024 }, async (request, reply) => {
    const timed = Object.hasOwn(request.body ?? {}, 'elapsedMs');
    fields(request.body, ['sessionId','phase','value', ...(timed ? ['elapsedMs'] : [])]);
    const { sessionId, phase, value, elapsedMs } = request.body;
    const failed = phase === 'load_failed' || phase === 'runtime_failed';
    if (typeof sessionId !== 'string' || !uuid.test(sessionId) || typeof phase !== 'string' || !Object.hasOwn(parents, phase) ||
        (timed && (!Number.isSafeInteger(elapsedMs) || elapsedMs < 0 || elapsedMs > 86_400_000)) ||
        (failed ? !failures.has(value) : phase === 'game_end' ? !['win','lose'].includes(value) : value !== null)) throw invalid();
    limit(reply, 'play-event-ip', request.ip, 480, 60_000);
    transaction(db, () => {
      const get = (name) => event.get(sessionId, name);
      const viewed = get('page_view');
      if (viewed?.game_id !== request.params.gameId || viewed.started_at < recent()) throw notFound();
      if (get(phase)) return;
      const parent = phase === 'game_exit' || phase === 'runtime_failed' ?
        get('runtime_failed') ?? get('game_end') ?? get('game_start') ?? get('load_failed') ?? get('load_success') ?? get('load_start') ?? viewed : get(parents[phase]);
      if (!parent || get('game_exit') || (phase === 'load_success' && get('load_failed')) ||
          (phase === 'load_failed' && get('load_success')) || (phase === 'runtime_failed' && !get('load_success')) ||
          (['game_start','game_end'].includes(phase) && get('runtime_failed'))) throw invalid('Play event arrived out of order.');
      const prior = parent.details && JSON.parse(parent.details).elapsedMs;
      if (timed && Number.isSafeInteger(prior) && elapsedMs < prior) throw invalid('Play timing arrived out of order.');
      const details = { ...(timed && { elapsedMs }), ...(phase === 'game_end' && { outcome: value }) };
      trace(db, { phase, role: 'public-player', status: failed ? 'failed' : 'succeeded', code: failed ? value : null,
        details: Object.keys(details).length ? details : null, parent: parent.id, sessionId,
        gameId: viewed.game_id, versionId: viewed.version_id, taskId: viewed.task_id, requestId: request.id });
    });
    return reply.code(204).send();
  });

  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions.url;
    if (!bundleRoutes.has(route) || ![200,304,502].includes(reply.statusCode)) return;
    const { gameId, taskId, versionId, '*': path } = request.params;
    const row = db.prepare(`SELECT game_id AS id,source_task_id FROM game_version_details
      WHERE version_id=? AND (game_id=? OR source_task_id=?)`).get(versionId, gameId ?? null, taskId ?? null);
    if (!row) return;
    const privateAccess = !route.startsWith(api);
    const hint = request.headers['x-play-session'];
    const viewed = !privateAccess && typeof hint === 'string' && uuid.test(hint) && event.get(hint, 'load_start');
    const load = viewed?.version_id === versionId && viewed.game_id === row.id && viewed.started_at >= recent() ? viewed : null;
    const status = reply.statusCode;
    trace(db, { taskId: row.source_task_id, gameId: row.id, versionId, sessionId: load?.session_id,
      parent: load?.id ?? publisher.get(versionId)?.id, phase: 'bundle_read', role: 'object-storage', requestId: request.id,
      status: status === 502 ? 'failed' : 'succeeded', output: request.bundleTraceDigest, code: request.bundleTraceError,
      details: { path, visibility: privateAccess ? 'preview' : 'public', httpStatus: status,
        backendMs: Math.round(reply.elapsedTime), cache: privateAccess ? 'bypass' : status === 304 ? 'revalidated' : status === 200 ? 'full' : 'unknown' } });
  });
}
