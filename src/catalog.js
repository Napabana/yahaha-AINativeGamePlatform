import { catalogPages } from './catalog-pages.js';
import { fields, invalid, notFound, transaction } from './http.js';

const api = '/api/v1/games';
const order = {
  new: '',
  popular: "(SELECT count(*) FROM game_reactions r WHERE r.game_id=g.id AND r.kind='like') DESC,",
  'most-played': '(SELECT count(*) FROM public_play_starts e WHERE e.game_id=g.id) DESC,',
};
const normalize = (value) => value.normalize('NFKC').trim().toLowerCase();
const from = 'FROM public_game_versions p JOIN games g ON g.id=p.game_id';
const matches = `($q='' OR instr(catalog_normalize(g.title),$q)>0 OR instr(catalog_normalize(g.description),$q)>0)
  AND ($tag='' OR EXISTS (SELECT 1 FROM json_each(g.tags_json) t WHERE catalog_normalize(t.value)=$tag))
  AND ($owner IS NULL OR EXISTS (SELECT 1 FROM game_reactions f WHERE f.user_id=$owner AND f.game_id=g.id AND f.kind='favorite'))`;
const select = `SELECT g.id,g.title,g.description,g.tags_json,g.published_at,p.version_id,u.display_name,
  (SELECT count(*) FROM game_reactions r WHERE r.game_id=g.id AND r.kind='like') AS likes,
  (SELECT count(*) FROM public_play_starts e WHERE e.game_id=g.id) AS plays,
  EXISTS(SELECT 1 FROM game_reactions r WHERE r.user_id=$viewer AND r.game_id=g.id AND r.kind='like') AS liked,
  EXISTS(SELECT 1 FROM game_reactions r WHERE r.user_id=$viewer AND r.game_id=g.id AND r.kind='favorite') AS favorited
  ${from} JOIN users u ON u.id=g.owner_id`;

function card(row, viewer) {
  return {
    id: row.id,
    title: row.title,
    author: { displayName: row.display_name },
    description: row.description,
    tags: JSON.parse(row.tags_json),
    publishedAt: row.published_at,
    coverUrl: `${api}/${row.id}/versions/${row.version_id}/bundle/assets/cover.png`,
    playUrl: `/play/${row.id}`,
    detailUrl: `/games/${row.id}`,
    likeCount: row.likes,
    playCount: row.plays,
    viewer: viewer ? { liked: Boolean(row.liked), favorited: Boolean(row.favorited) } : null,
  };
}

function filter(value, maximum) {
  if (typeof value !== 'string' || [...value].length > maximum || /[\u0000-\u001f\u007f]/.test(value)) throw invalid();
  return normalize(value);
}

export function registerCatalog(app, { db, currentUser, authenticated, origin, limit: rateLimit }) {
  db.function('catalog_normalize', { deterministic: true }, normalize);
  const first = Object.fromEntries(Object.entries(order).map(([sort, rank]) => [sort, db.prepare(`SELECT g.id ${from}
    WHERE ${matches} ORDER BY ${rank} g.published_at DESC,g.id DESC LIMIT $maximum`)]));
  const one = db.prepare(`${select} WHERE g.id=$id`);
  const filteredOne = db.prepare(`${select} WHERE g.id=$id AND ${matches}`);
  const visible = db.prepare('SELECT 1 FROM public_game_versions WHERE game_id=?');
  const add = db.prepare('INSERT INTO game_reactions VALUES (?,?,?) ON CONFLICT(user_id,kind,game_id) DO NOTHING');
  const remove = db.prepare('DELETE FROM game_reactions WHERE user_id=? AND game_id=? AND kind=?');
  const page = catalogPages();

  function detail(id, viewer = null) {
    const row = one.get({ $id: id, $viewer: viewer });
    if (!row) throw notFound();
    return card(row, viewer);
  }
  function list(request, viewer, owner = null) {
    const { limit = '20', cursor, q = '', tag = '', sort = 'new', ...unknown } = request.query;
    if (Object.keys(unknown).length || typeof limit !== 'string' || !/^(?:[1-9]|[1-4][0-9]|50)$/.test(limit) ||
        typeof sort !== 'string' || !Object.hasOwn(order, sort)) throw invalid('Choose a valid sort and a page size from 1 to 50.');
    const filters = { $q: filter(q, 120), $tag: filter(tag, 40), $owner: owner };
    return page({ cursor, size: Number(limit), scope: JSON.stringify([viewer, sort, filters]),
      orderedIds: (maximum) => first[sort].all({ ...filters, $maximum: maximum }).map(({ id }) => id),
      read(id) {
        const row = filteredOne.get({ ...filters, $id: id, $viewer: viewer });
        return row ? card(row, viewer) : null;
      } });
  }
  app.get(api, async (request) => list(request, currentUser(request)?.id ?? null));
  app.get('/api/v1/me/favorites', { onRequest: authenticated }, async (request) => list(request, request.user.id, request.user.id));
  app.get(`${api}/:gameId`, async (request) => detail(request.params.gameId, currentUser(request)?.id ?? null));
  for (const kind of ['like', 'favorite']) {
    app.put(`${api}/:gameId/${kind}`, { onRequest: [authenticated, origin], bodyLimit: 1024 }, async (request, reply) => {
      fields(request.body, ['active']);
      if (typeof request.body.active !== 'boolean') throw invalid();
      const { gameId } = request.params;
      const userId = request.user.id;
      rateLimit(reply, 'catalog-reaction', userId, 120, 60_000);
      return transaction(db, () => {
        if (!visible.get(gameId)) throw notFound();
        (request.body.active ? add : remove).run(userId, gameId, kind);
        return detail(gameId, userId);
      });
    });
  }
  return { detail };
}
