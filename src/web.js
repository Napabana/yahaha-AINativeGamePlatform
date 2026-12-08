import { readFileSync } from 'node:fs';
import { gameDetailPage } from './game-detail.js';
import { notFound } from './http.js';
import { uuid } from './web/scene-contract.js';

const html = 'text/html; charset=utf-8';
const css = 'text/css; charset=utf-8';
const js = 'text/javascript; charset=utf-8';
const read = (file) => readFileSync(new URL(`./web/${file}`, import.meta.url));
const playerStyle = read('runtime-player.css');
const load = (file, type) => {
  const bytes = read(file);
  return { type, bytes: ['arcade.css', 'create.css'].includes(file) ? Buffer.concat([bytes, Buffer.from('\n'), playerStyle]) : bytes };
};
const resources = [
  ['/reactions.js', 'reactions.js', js],
  ['/platform.css', 'platform.css', css], ['/platform.js', 'platform.js', js],
  ['/auth', 'auth.html', html], ['/auth/activate', 'auth.html', html], ['/auth.css', 'auth.css', css],
  ['/account-access.css', 'account-access.css', css], ['/auth-client.js', 'auth-client.js', js],
  ['/account-admin.js', 'account-admin.js', js],
  ['/create.css', 'create.css', css], ['/create-client.js', 'create-client.js', js], ['/task-history.js', 'task-history.js', js],
  ['/task-recovery.js', 'task-recovery.js', js],
  ['/scene-contract.js', 'scene-contract.js', js], ['/preview-client.js', 'preview-client.js', js],
  ['/runtime-player.js', 'runtime-player.js', js], ['/player-facts.js', 'player-facts.js', js],
  ['/v2-contract.js', 'v2-contract.js', js],
  ['/arcade.css', 'arcade.css', css], ['/discovery.css', 'discovery.css', css],
  ['/home-client.js', 'home-client.js', js], ['/play-client.js', 'play-client.js', js],
  ['/game-detail-client.js', 'game-detail-client.js', js], ['/discovery-messages.js', 'discovery-messages.js', js],
  ['/preferences.js', 'preferences.js', js], ['/ui.js', 'ui.js', js], ['/messages.js', 'messages.js', js],
  ['/works.css', 'works.css', css], ['/works-client.js', 'works-client.js', js], ['/remix-link.js', 'remix-link.js', js],
  ['/works-navigation.js', 'works-navigation.js', js],
].map(([path, file, type]) => ({ path, ...load(file, type) }));
const home = load('home.html', html);
const create = load('create.html', html);
const play = load('play.html', html);
const admin = load('admin.html', html);
const operatorManagement = load('admin-operators.html', html);
const history = load('task-history.html', html);
const works = load('works.html', html);

export function registerWeb(app, { db, runtimeOrigin, currentUser, operatorRead, catalog }) {
  const ownsTask = db.prepare('SELECT 1 FROM generation_tasks WHERE id=? AND owner_id=?');
  const ownsGame = db.prepare('SELECT 1 FROM games WHERE id=? AND owner_id=?');
  const hasVersion = db.prepare('SELECT 1 FROM game_versions WHERE game_id=? AND id=?');
  const isArchived = db.prepare('SELECT 1 FROM game_lifecycle WHERE game_id=? AND archived_at IS NOT NULL');
  const live = db.prepare(`SELECT g.id AS gameId,g.title,g.owner_id AS ownerId,p.version_id AS versionId,
    v.source_task_id AS taskId,coalesce(l.remix_allowed,0) AS remixAllowed,
    d.kind,d.source_game_id AS sourceGameId,d.source_version_id AS sourceVersionId,s.version_id IS NOT NULL AS sourceLive
    FROM public_game_versions p JOIN games g ON g.id=p.game_id
    LEFT JOIN game_version_details v ON v.game_id=p.game_id AND v.version_id=p.version_id
    LEFT JOIN game_lifecycle l ON l.game_id=g.id
    LEFT JOIN game_derivations d ON d.task_id=v.source_task_id
    LEFT JOIN public_game_versions s ON s.game_id=d.source_game_id AND s.version_id=d.source_version_id
    WHERE p.game_id=?`);
  const send = (reply, { bytes, type }, privateImages = false) => reply
    .header('Content-Security-Policy', `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'${privateImages ? ' data:' : ''}; connect-src 'self'; frame-src ${runtimeOrigin}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`)
    .header('Referrer-Policy', 'no-referrer')
    .header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
    .type(type).send(bytes);
  for (const resource of resources) {
    app.get(resource.path, async (_request, reply) => send(reply, resource));
  }
  app.get('/', async (_request, reply) => send(reply, home));
  app.get('/favorites', async (request, reply) => currentUser(request) ? send(reply, home) : reply.redirect('/auth'));
  if (catalog) {
    app.get('/games/:gameId', async (request, reply) => {
      const game = catalog.detail(request.params.gameId);
      return send(reply, { bytes: gameDetailPage(game), type: html });
    });
  }
  app.get('/play/:gameId', async (request, reply) => {
    if (isArchived.get(request.params.gameId)) throw notFound();
    return send(reply, play);
  });
  app.get('/api/v1/games/:gameId/player-actions', async (request) => {
    const row = live.get(request.params.gameId);
    if (!row) throw notFound();
    const owner = currentUser(request)?.id === row.ownerId;
    return { owner, canEdit: Boolean(owner && row.taskId && ownsTask.get(row.taskId, row.ownerId)),
      versionId: row.versionId, canRemix: !owner && Boolean(row.remixAllowed) };
  });
  app.get('/api/v1/games/:gameId/provenance', async (request) => {
    const row = live.get(request.params.gameId);
    if (!row) throw notFound();
    return { versionId: row.versionId, remixAllowed: Boolean(row.remixAllowed), provenance: row.kind === 'remix' ? {
      kind: row.kind, ...(row.sourceLive ? { gameId: row.sourceGameId, versionId: row.sourceVersionId } : {}),
    } : row.kind ? { kind: row.kind } : null };
  });
  app.get('/api/v1/games/:gameId/remix/source', async (request) => {
    const row = live.get(request.params.gameId);
    if (!row?.remixAllowed) throw notFound();
    const { gameId, versionId, title } = row;
    return { gameId, versionId, title };
  });
  app.get('/remix/:gameId', async (request, reply) => {
    if (!live.get(request.params.gameId)?.remixAllowed) throw notFound();
    if (!currentUser(request)) return reply.redirect('/auth');
    return send(reply, works);
  });
  const worksPage = async (request, reply) => {
    const user = currentUser(request);
    if (!user) return reply.redirect('/auth');
    const { gameId, versionId } = request.params;
    if ((gameId && !ownsGame.get(gameId, user.id)) || (versionId && !hasVersion.get(gameId, versionId))) throw notFound();
    return send(reply, works);
  };
  for (const path of ['/works', '/works/:gameId', '/works/:gameId/versions/:versionId', '/works/:gameId/edit/:versionId']) app.get(path, worksPage);
  app.get('/create', async (request, reply) => currentUser(request) ? send(reply, create, true) : reply.redirect('/auth'));
  const taskPage = async (request, reply) => {
    const user = currentUser(request);
    if (!user) return reply.redirect('/auth');
    if (!ownsTask.get(request.params.taskId, user.id)) throw notFound();
    return send(reply, create, true);
  };
  for (const path of ['/create/tasks/:taskId', '/create/tasks/:taskId/preview', '/create/tasks/:taskId/edit']) app.get(path, taskPage);
  app.get('/create/history', async (request, reply) => currentUser(request) ? send(reply, history, true) : reply.redirect('/auth'));
  app.get('/api/v1/account/admin-access', { onRequest: operatorRead }, async (_request, reply) => reply.code(204).send());
  app.get('/admin', { onRequest: operatorRead }, async (request, reply) => {
    const { kind, view, taskId, task } = request.query;
    const legacyId = taskId ?? task;
    if (!kind && !view && typeof legacyId === 'string' && uuid.test(legacyId)) {
      return reply.redirect(`/admin?kind=task&id=${legacyId}`);
    }
    return send(reply, admin, true);
  });
  app.get('/admin/operators', { onRequest: operatorRead }, async (_request, reply) => send(reply, operatorManagement));
  for (const [file, type] of [
    ['admin.css', css], ['admin-client.js', js], ['admin-operator-nav.js', js],
    ['admin-operators.css', css], ['admin-operators.js', js],
  ]) {
    const resource = load(file, type);
    app.get(`/${file}`, { onRequest: operatorRead }, async (_request, reply) => send(reply, resource));
  }
  const runtimeConfig = async () => ({ runtimeOrigin });
  app.get('/create/runtime-config.json', runtimeConfig);
  app.get('/runtime-config.json', runtimeConfig);
}
