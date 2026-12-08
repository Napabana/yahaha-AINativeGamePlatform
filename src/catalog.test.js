import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from './app.js';
import { bundles } from './bundles.js';
import { migrate, openDatabase } from './db.js';
import { iso, sha256 } from './http.js';
import { seedDemos } from '../scripts/product/seed-demos.mjs';

const origin = 'http://localhost:8080';
const time = '2026-12-07T21:00:00.000Z';
const runtimeOrigin = 'http://127.0.0.1:8081';
const list = '/api/v1/games';
const favorites = '/api/v1/me/favorites';

function fixture(t) {
  const db = openDatabase(':memory:');
  migrate(db);
  const objects = new Map();
  const storage = {
    bucket: 'test-objects',
    async check() {},
    async putObject(key, mime, bytes) { objects.set(key, { mime, type: mime, bytes: Buffer.from(bytes) }); },
    async readObject(key, mime, size) {
      const object = objects.get(key);
      if (!object || (mime !== undefined && object.mime !== mime) || (size !== undefined && object.bytes.length !== size)) return null;
      return object;
    },
  };
  const manifestKey = randomBytes(32).toString('hex');
  const manifestKeyId = 'fixture';
  const bundle = bundles({ db, storage, manifestKey, manifestKeyId });
  const app = createApp({ db, storage, appOrigin: origin, runtimeOrigin, checkDatabase() {},
    manifestKey, manifestKeyId, closeDependencies: () => db.close() });
  t.after(() => app.close());
  const owner = randomUUID();
  db.prepare('INSERT INTO users VALUES (?,?,?,?,?)').run(owner, 'private@example.test', 'Arcade Author', 'disabled', time);
  const request = (url, { cookie, method = 'GET', payload, requestOrigin = origin } = {}) => app.inject({ url, method, payload,
    headers: { host: 'localhost:8080', origin: requestOrigin, ...(cookie && { cookie }) } });
  function actor() {
    const id = randomUUID();
    const token = randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO users VALUES (?,?,?,?,?)').run(id, `${id}@example.test`, 'Private player', 'disabled', time);
    db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(sha256(token), id, iso(Date.now() + 600_000));
    return { id, cookie: `yh_session=${token}` };
  }
  async function add(title, publishedAt, background, tags = ['Arcade', 'Collect']) {
    const id = randomUUID();
    const version = randomUUID();
    const spec = { title, description: `Collect the star in ${title}.`, tags };
    const scene = { dslVersion: 1, grid: { width: 8, height: 8, walls: [] },
      player: { x: 0, y: 0, speed: 3, health: 2 }, entities: [{ id: 'star', x: 1, y: 0, type: 'collectible' }],
      rules: { win: { kind: 'collect', target: 1 } }, palette: { background, wall: '#bbbbbb', player: '#ffffff', accent: '#ffcc77' } };
    db.prepare(`INSERT INTO games(id,owner_id,title,description,tags_json,status) VALUES (?,?,?,?,?,'draft')`)
      .run(id, owner, title, spec.description, JSON.stringify(spec.tags));
    db.prepare(`INSERT INTO game_versions VALUES (?,?,1,'draft',?)`).run(version, id, time);
    const rows = await bundle.create({ scene, spec, assets: [], gameId: id, versionId: version, signal: AbortSignal.timeout(5000) });
    const index = db.prepare('INSERT INTO bundle_artifacts VALUES (?,?,?,?,?,?,?)');
    for (const row of rows) index.run(version, row.path, row.bucket, row.storage_key, row.size, row.mime_type, row.sha256);
    if (publishedAt) {
      db.prepare("UPDATE game_versions SET status='published' WHERE id=?").run(version);
      db.prepare("UPDATE games SET status='published',current_version_id=?,published_at=? WHERE id=?").run(version, publishedAt, id);
      db.prepare('INSERT INTO publish_records VALUES (?,?,?,?)').run(id, version, owner, publishedAt);
    }
    return { id, version, spec, scene, publishedAt };
  }
  return { request, add, objects, db, actor, seed: () => seedDemos(db, storage, { manifestKey, manifestKeyId }) };
}

test('public library paginates published metadata and serves distinct verified covers and the current bundle', async (t) => {
  const { request, add, objects } = fixture(t);
  assert.deepEqual((await request(list)).json(), { items: [], nextCursor: null });
  const a = await add('First arcade', time, '#142052');
  const b = await add('Second arcade', time, '#542037');
  const c = await add('Older arcade', '2026-12-06T21:00:00.000Z', '#133819');
  const draft = await add('Private draft', null, '#ffffff');
  const expected = [...[a, b].sort((left, right) => right.id.localeCompare(left.id)), c];
  let cursor;
  const covers = new Set();
  for (const game of expected) {
    const page = await request(`${list}?limit=1${cursor ? `&cursor=${cursor}` : ''}`);
    assert.equal(page.statusCode, 200, page.body);
    assert.equal(page.headers['cache-control'], 'no-store');
    const { items, nextCursor } = page.json();
    const base = `${list}/${game.id}/versions/${game.version}/bundle/`;
    const card = { id: game.id, ...game.spec, author: { displayName: 'Arcade Author' }, publishedAt: game.publishedAt,
      coverUrl: `${base}assets/cover.png`, playUrl: `/play/${game.id}`, detailUrl: `/games/${game.id}`,
      likeCount: 0, playCount: 0, viewer: null };
    assert.deepEqual(items, [card]);
    assert.deepEqual((await request(`${list}/${game.id}`)).json(), card);
    const cover = await request(card.coverUrl);
    assert.equal(cover.statusCode, 200);
    assert.equal(cover.headers['content-type'], 'image/png');
    covers.add(cover.rawPayload.toString('base64'));
    const play = (await request(`${list}/${game.id}/play`)).json();
    assert.equal(play.manifestUrl, `${base}manifest.json`);
    assert.equal((await request(play.manifestUrl)).json().versionId, game.version);
    assert.deepEqual((await request(`${base}scene.json`)).json(), game.scene);
    cursor = nextCursor;
    assert.equal(typeof cursor === 'string', game !== c);
  }
  assert.equal(covers.size, expected.length);
  for (const path of [`/${draft.id}`, `/${draft.id}/play`, `/${draft.id}/versions/${draft.version}/bundle/assets/cover.png`,
    `/${a.id}/versions/${b.version}/bundle/manifest.json`]) {
    assert.equal((await request(list + path)).statusCode, 404);
  }
  assert.equal((await request(`/games/${draft.id}`)).statusCode, 404);
  assert.equal((await request(`${list}?limit=51`)).statusCode, 400);
  assert.equal((await request(`${list}?cursor=broken`)).json().error.code, 'INVALID_CURSOR');
  objects.delete(`bundles/${a.id}/${a.version}/assets/cover.png`);
  assert.equal((await request(`${list}/${a.id}/versions/${a.version}/bundle/assets/cover.png`)).statusCode, 502);
  assert.equal((await request(`${list}/${a.id}/play`)).statusCode, 200);
});

test('normal page routes expose the library and anonymous Play with the same-origin image policy', async (t) => {
  const { request } = fixture(t);
  const home = await request('/');
  assert.equal(home.statusCode, 200);
  assert.match(home.body, /Game library/);
  assert.match(home.headers['content-security-policy'], /img-src 'self';/);
  const play = await request(`/play/${randomUUID()}`);
  assert.equal(play.statusCode, 200);
  assert.match(play.body, /\/play-client\.js/);
  assert.match(play.headers['content-security-policy'], /frame-src http:\/\/127\.0\.0\.1:8081;/);
  assert.deepEqual((await request('/runtime-config.json')).json(), { runtimeOrigin });
  assert.equal((await request('/create')).headers.location, '/auth');
});

test('combined discovery keeps each sort stable through changes and drops quarantined results', async (t) => {
  const { db, request, add, actor } = fixture(t);
  const a = await add('Alpha', time, '#142052');
  const b = await add('Beta', '2026-12-06T21:00:00.000Z', '#542037');
  const c = await add('Gamma', '2026-12-05T21:00:00.000Z', '#133819');
  await add('Another tag', time, '#142052', ['Puzzle']);
  await add('Unpublished star', null, '#142052');
  const { cookie } = actor();
  const ids = ({ items }) => items.map(({ id }) => id);
  const filters = `${list}?q=COLLECT+THE+STAR&tag=+arcade+`;
  assert.deepEqual(ids((await request(`${filters}&q=duplicate`)).statusCode === 400 ? { items: [] } : { items: [{ id: 'invalid' }] }), []);
  assert.deepEqual(ids((await request(`${list}?q=+&tag=`)).json()).sort(),
    [...ids((await request(list)).json())].sort());
  assert.deepEqual((await request(`${list}?q=missing&tag=Arcade`)).json(), { items: [], nextCursor: null });
  assert.deepEqual((await request(`${list}?q=Alpha&tag=Puzzle`)).json(), { items: [], nextCursor: null });
  assert.deepEqual(ids((await request(`${list}?q=alPHa&tag=Arcade`)).json()), [a.id]);
  const pages = new Map();
  for (const sort of ['new', 'popular', 'most-played']) {
    const url = `${filters}&sort=${sort}&limit=1`;
    const page = (await request(url)).json();
    assert.deepEqual(ids(page), [a.id]);
    assert.ok(page.nextCursor);
    pages.set(url, page.nextCursor);
  }
  const late = await add('Late star', '2026-12-08T21:00:00.000Z', '#142052');
  assert.equal((await request(`${list}/${c.id}/like`, { method: 'PUT', cookie, payload: { active: true } })).statusCode, 200);
  db.prepare('INSERT INTO admin_version_holds VALUES (?,?)').run(b.version, time);
  for (const [url, cursor] of pages) {
    const next = (await request(`${url}&cursor=${cursor}`)).json();
    assert.deepEqual(ids(next), [c.id]);
    assert.equal(next.nextCursor, null);
    for (const mismatch of [`${list}?cursor=${cursor}`, `${url}&cursor=${cursor}x`]) {
      assert.equal((await request(mismatch)).json().error.code, 'INVALID_CURSOR');
    }
  }
  assert.deepEqual(ids((await request(`${filters}&sort=new`)).json()), [late.id, a.id, c.id]);
  assert.deepEqual(ids((await request(`${filters}&sort=popular`)).json()), [c.id, late.id, a.id]);
  assert.equal((await request(`/games/${b.id}`)).statusCode, 404);
  assert.equal((await request(`${list}/${b.id}`)).statusCode, 404);
});

test('public details are escaped and only the signed-in player can read or change their relationships', async (t) => {
  const { db, request, add, actor } = fixture(t);
  const a = actor(), b = actor();
  const one = await add('Sky <Cloud>', time, '#142052');
  const two = await add('Ocean', time, '#133819');
  const url = `${list}/${one.id}`;
  const html = await request(`/games/${one.id}`, a);
  assert.equal(html.statusCode, 200);
  assert.match(html.headers['content-type'], /^text\/html/);
  assert.equal(html.headers['cache-control'], 'no-store');
  assert.match(html.body, /<h1 id="game-title">Sky &lt;Cloud&gt;<\/h1>/);
  assert.doesNotMatch(html.body, /private@example\.test|<Cloud>/);
  assert.match(html.body, new RegExp(`/play/${one.id}`));
  assert.equal((await request('/favorites')).headers.location, '/auth');
  assert.equal((await request('/favorites', a)).statusCode, 200);
  assert.equal((await request(favorites)).statusCode, 401);
  const set = (kind, active, player, id = one.id) => request(`${list}/${id}/${kind}`, { ...player, method: 'PUT', payload: { active } });
  assert.equal((await set('like', true)).statusCode, 401);
  assert.equal((await set('like', true, { ...a, requestOrigin: 'http://other.test' })).statusCode, 403);
  assert.equal((await set('like', 'true', a)).statusCode, 400);
  for (const count of [1, 1]) assert.equal((await set('like', true, a)).json().likeCount, count);
  assert.deepEqual((await request(url, b)).json().viewer, { liked: false, favorited: false });
  assert.equal((await set('like', true, b)).json().likeCount, 2);
  for (const count of [1, 1]) assert.equal((await set('like', false, a)).json().likeCount, count);
  for (let i = 0; i < 2; i++) assert.equal((await set('favorite', true, a)).json().viewer.favorited, true);
  assert.equal((await set('favorite', true, a, two.id)).statusCode, 200);
  assert.deepEqual((await request(favorites, b)).json(), { items: [], nextCursor: null });
  const page = await request(`${favorites}?limit=1`, a);
  assert.equal(page.headers['cache-control'], 'no-store');
  const { nextCursor } = page.json();
  assert.ok(nextCursor);
  assert.equal((await request(`${favorites}?limit=1&cursor=${nextCursor}`, b)).json().error.code, 'INVALID_CURSOR');
  const publicCard = (await request(url)).json();
  assert.equal(publicCard.viewer, null);
  assert.equal(publicCard.likeCount, 1);
  assert.equal('favoriteCount' in publicCard, false);
  assert.equal((await set('favorite', false, a)).json().viewer.favorited, false);
  assert.equal((await set('favorite', false, a)).json().viewer.favorited, false);
  db.prepare('INSERT INTO admin_game_holds VALUES (?,?)').run(two.id, time);
  assert.equal((await set('favorite', true, a, two.id)).statusCode, 404);
  assert.deepEqual((await request(favorites, a)).json(), { items: [], nextCursor: null });
  assert.equal((await set('like', false, b)).json().likeCount, 0);
});

test('most played uses persisted successful session starts and reconciles with operator counts', async (t) => {
  const { db, request, actor, seed } = fixture(t);
  const [{ gameId }, { gameId: otherId }] = await seed();
  const start = (id, sessionId) => request(`${list}/${id}/play-session`, { method: 'POST', payload: { sessionId, retryOf: null } });
  const event = (id, sessionId, phase, value = null) => request(`${list}/${id}/play-events`, { method: 'POST', payload: { sessionId, phase, value } });
  async function run(id, failed = false) {
    const session = randomUUID();
    assert.equal((await start(id, session)).statusCode, 200);
    assert.equal((await event(id, session, 'game_start')).statusCode, 400);
    assert.equal((await event(id, session, 'load_start')).statusCode, 204);
    if (failed) {
      assert.equal((await event(id, session, 'load_failed', 'LOAD_FAILED')).statusCode, 204);
      return;
    }
    for (const phase of ['load_success', 'game_start', 'game_start']) assert.equal((await event(id, session, phase)).statusCode, 204);
  }
  await run(gameId);
  await run(otherId, true);
  const before = (await request(`${list}?sort=most-played&limit=1`)).json();
  assert.equal(before.items[0].id, gameId);
  assert.equal(before.items[0].playCount, 1);
  await run(otherId);
  await run(otherId);
  const tail = (await request(`${list}?sort=most-played&cursor=${before.nextCursor}`)).json();
  assert.ok(tail.items.some(({ id, playCount }) => id === otherId && playCount === 2));
  assert.ok(tail.items.every(({ id }) => id !== gameId));
  assert.equal((await request(`${list}?sort=most-played`)).json().items[0].id, otherId);
  const operator = actor();
  db.prepare('INSERT INTO operators VALUES (?,?)').run(operator.id, iso());
  const report = (await request(`/api/v1/admin/observability?game=${gameId}`, operator)).json();
  const detail = (await request(`${list}/${gameId}`)).json();
  assert.equal(report.play.find(({ phase }) => phase === 'game_start').samples, detail.playCount);
});
