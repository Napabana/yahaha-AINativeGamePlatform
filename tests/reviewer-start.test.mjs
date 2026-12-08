import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { seedCoastalPost } from '../scripts/product/seed-coastal-post.mjs';
import { startReviewer } from '../scripts/product/start-reviewer.mjs';
import { createApp } from '../src/app.js';
import { bundles } from '../src/bundles.js';
import { migrate, openDatabase } from '../src/db.js';
import { sha256 } from '../src/http.js';

const directory = new URL('../scripts/product/fixtures/coastal-post/', import.meta.url);
const exported = JSON.parse(await readFile(new URL('public-version.json', directory), 'utf8'));
const { gameId, versionId } = exported;
const api = `/api/v1/games/${gameId}`;
const base = `${api}/versions/${versionId}/bundle/`;
const prefix = `bundles/${gameId}/${versionId}/`;
const appOrigin = 'http://localhost:8080';
const runtimeOrigin = 'http://127.0.0.1:8081';

function setup(t) {
  const db = openDatabase(':memory:');
  migrate(db);
  const objects = new Map();
  const config = { manifestKey: '51'.repeat(32), manifestKeyId: 'review-test' };
  const writes = [];
  const reads = [];
  const storage = {
    bucket: 'review-fixture-test',
    async putObject(key, mimeType, bytes) {
      writes.push(key);
      if (objects.has(key)) return false;
      objects.set(key, { mimeType, bytes: Buffer.from(bytes) });
      return true;
    },
    async readObject(key, mimeType, max) {
      reads.push(key);
      const value = objects.get(key);
      if (!value) return null;
      return value.mimeType === mimeType && value.bytes.length <= max ? value : { corrupt: true };
    },
  };
  const app = createApp({ db, storage, ...config, appOrigin, runtimeOrigin, startGenerationWorker: false });
  t.after(async () => { await app.close(); db.close(); });
  return { db, storage, config, objects, writes, reads, seed: () => seedCoastalPost(db, storage, config),
    get: (url) => app.inject({ url, headers: { host: new URL(appOrigin).host } }) };
}

test('Coastal Post is installed once and served through public V2 routes', async (t) => {
  const { db, seed, get, objects, writes, storage, config } = setup(t);
  const results = await Promise.all([seed(), seed()]);
  assert.equal(results.filter(({ created }) => created).length, 1);
  const first = results.find(({ created }) => created);
  assert.equal(first.taskId, null);
  assert.deepEqual([first.gameId, first.versionId], [gameId, versionId]);
  const before = writes.length;
  assert.deepEqual(await seed(), { ...first, created: false });
  assert.equal(writes.length, before);
  for (const table of ['generation_tasks', 'agent_steps', 'generation_checkpoints', 'artifacts', 'sessions', 'oauth_identities']) {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
  }
  assert.equal(db.prepare('SELECT source_task_id FROM game_version_details WHERE version_id=?').get(versionId).source_task_id, null);
  assert.equal(db.prepare('SELECT count(*) AS n FROM publish_records').get().n, 1);
  assert.equal(objects.size, exported.files.length + 1);
  const stored = bundles({ db, storage, ...config });
  const wrongKey = bundles({ db, storage, ...config, manifestKey: '52'.repeat(32) });
  assert.equal((await stored.manifest(gameId, versionId)).value.keyId, config.manifestKeyId);
  await assert.rejects(wrongKey.manifest(gameId, versionId), { code: 'ARTIFACT_INTEGRITY' });
  await assert.rejects(stored.verifyPublish(gameId, versionId, AbortSignal.timeout(5000)), { code: 'ARTIFACT_INTEGRITY' });

  const list = await get('/api/v1/games');
  const [card] = list.json().items;
  assert.equal(card.id, gameId);
  assert.equal(card.title, exported.title);
  assert.equal(card.coverUrl, `${base}${exported.cover}`);
  assert.equal((await get(`/play/${gameId}`)).statusCode, 200);
  assert.equal((await get('/runtime-config.json')).json().runtimeOrigin, runtimeOrigin);
  const descriptor = await get(`${api}/play`);
  assert.equal(descriptor.statusCode, 200);
  assert.equal(descriptor.json().manifestUrl, `${base}manifest.json`);
  const manifest = await get(descriptor.json().manifestUrl);
  assert.equal(manifest.statusCode, 200);
  assert.deepEqual(manifest.json().files, exported.files);
  for (const { path, size, sha256: digest } of exported.files) {
    const response = await get(`${base}${path}`);
    assert.equal(response.statusCode, 200, path);
    assert.equal(response.rawPayload.length, size, path);
    assert.equal(sha256(response.rawPayload), digest, path);
    if (path.endsWith('.js')) {
      assert.equal(response.headers['content-type'], 'application/octet-stream');
      assert.equal(response.headers['content-disposition'], 'attachment');
    }
  }
  for (const path of ['plan.json', 'qa.json', 'evidence/0-start.png']) assert.equal((await get(`${base}${path}`)).statusCode, 404);
  const details = await get(`${api}/player-details`);
  assert.equal(details.statusCode, 200);
  assert.deepEqual(details.json().controls.map(({ key }) => key), ['ArrowLeft', 'ArrowRight']);
  assert.deepEqual(details.json().winScenarios, []);

  objects.get(`${prefix}${exported.entry}`).bytes[0] ^= 1;
  await assert.rejects(seed(), { code: 'ARTIFACT_INTEGRITY' });
  assert.equal(writes.length, before);
  assert.equal((await get(`${base}${exported.entry}`)).statusCode, 502);
});

test('an existing full publication keeps its author, dates and object index', async (t) => {
  const { db, seed, writes, objects, reads, config } = setup(t);
  await seed();
  const owner = 'existing-local-publisher';
  const publishedAt = '2026-01-02T03:04:05.000Z';
  db.prepare('INSERT INTO users VALUES (?,?,?,?,?)').run(owner, 'existing@example.test', 'Existing author', 'disabled-for-test', publishedAt);
  db.prepare('UPDATE games SET owner_id=?,published_at=? WHERE id=?').run(owner, publishedAt, gameId);
  db.prepare('UPDATE publish_records SET published_by=?,published_at=? WHERE version_id=?').run(owner, publishedAt, versionId);

  // Give the installed public objects a regular V2 manifest and private paths.
  // The preservation path must never fetch or interpret these private entries.
  const privateFiles = ['plan.json', 'qa.json'].map((path) => ({ path, mimeType: 'application/json', size: 2, sha256: sha256('{}') }));
  const full = { ...exported, keyId: config.manifestKeyId,
    files: [...exported.files, ...privateFiles].sort((a, b) => (a.path > b.path) - (a.path < b.path)) };
  const canonical = (value) => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` :
    value !== null && typeof value === 'object'
      ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
      : JSON.stringify(value);
  const signature = createHmac('sha256', Buffer.from(config.manifestKey, 'hex')).update(canonical(full)).digest('base64url');
  const bytes = Buffer.from(canonical({ ...full, signature }));
  objects.set(`${prefix}manifest.json`, { mimeType: 'application/json', bytes });
  db.prepare("UPDATE bundle_artifacts SET size=?,sha256=? WHERE version_id=? AND path='manifest.json'").run(bytes.length, sha256(bytes), versionId);
  const publication = db.prepare('SELECT * FROM publish_records WHERE version_id=?');
  const index = db.prepare('SELECT * FROM bundle_artifacts WHERE version_id=? ORDER BY path');
  const before = [publication.get(versionId), index.all(versionId), writes.length];
  reads.length = 0;
  assert.deepEqual(await seed(), { gameId, versionId, publishedAt, taskId: null, source: 'previously-published-create', created: false });
  assert.deepEqual([publication.get(versionId), index.all(versionId), writes.length], before);
  assert.ok(reads.every((key) => !privateFiles.some(({ path }) => key.endsWith(path))));
});

test('a partial install accepts identical objects and refuses to overwrite a conflicting object', async (t) => {
  const { db, seed, objects } = setup(t);
  const { path, mimeType } = exported.files[0];
  const bytes = await readFile(new URL(path, directory));
  const wrong = Buffer.from(bytes);
  wrong[0] ^= 1;
  const key = `${prefix}${path}`;
  objects.set(key, { mimeType, bytes: wrong });
  await assert.rejects(seed(), { code: 'ARTIFACT_INTEGRITY' });
  assert.equal(objects.get(key).bytes, wrong);
  assert.equal(db.prepare('SELECT count(*) AS n FROM games').get().n, 0);
  objects.set(key, { mimeType, bytes });
  assert.equal((await seed()).created, true);
  assert.equal(objects.get(key).bytes, bytes);
});

test('unsigned export validation prevents altered bytes and private files from reaching storage', async (t) => {
  const { db, storage, config, writes } = setup(t);
  const bundle = bundles({ db, storage, ...config });
  const files = new Map(await Promise.all(exported.files.map(async ({ path }) => [path, await readFile(new URL(path, directory))])));
  const signal = AbortSignal.timeout(5000);
  await assert.rejects(bundle.create({ files, spec: exported, gameId, versionId, signal }), { code: 'ARTIFACT_INTEGRITY' });
  const privateFile = Buffer.from('{}');
  const invalidExport = { ...exported, files: [...exported.files.slice(0, -1),
    { path: 'qa.json', mimeType: 'application/json', size: privateFile.length, sha256: sha256(privateFile) }, exported.files.at(-1)] };
  await assert.rejects(bundle.importPublicVersion(invalidExport, new Map([...files, ['qa.json', privateFile]]), signal), { code: 'ARTIFACT_INTEGRITY' });
  files.get(exported.entry)[0] ^= 1;
  await assert.rejects(bundle.importPublicVersion(exported, files, signal), { code: 'ARTIFACT_INTEGRITY' });
  assert.deepEqual(writes, []);
});

test('launcher seeds only after Compose readiness and reports subprocess failures', () => {
  function launch(fail) {
    const steps = [];
    const logs = [];
    const run = () => startReviewer({ log: (line) => logs.push(line), execute(command, args, options) {
      const step = command === 'docker' ? args[5] === 'exec' ? args.at(-1) : args[5] : 'init';
      steps.push({ command, args, options, step });
      return { status: step === fail ? 9 : 0 };
    } });
    return { steps, logs, run };
  }
  const startup = launch('up');
  assert.throws(startup.run, /startup.*9/i);
  assert.deepEqual(startup.steps.map(({ step }) => step), ['init', 'config', 'up']);
  assert.ok(!startup.logs.some((line) => line.includes('Reviewer stack ready')));

  const failure = launch('scripts/product/seed-reviewer.mjs');
  assert.throws(failure.run, /install.*9/i);
  assert.ok(!failure.logs.some((line) => line.includes('Reviewer stack ready')));

  const success = launch();
  success.run();
  assert.deepEqual(success.steps.map(({ step }) => step), ['init', 'config', 'up', '/health/generation', 'scripts/product/seed-reviewer.mjs']);
  assert.ok(success.steps.every(({ options }) => options.cwd === success.steps[0].options.cwd && !options.shell));
  assert.deepEqual(success.steps.at(-1).args.slice(-5), ['exec', '-T', 'app', 'node', 'scripts/product/seed-reviewer.mjs']);
  assert.match(success.logs.at(-1), /Reviewer stack ready/);
});
