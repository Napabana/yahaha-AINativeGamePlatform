import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import sharp from 'sharp';
import { openDatabase } from './db.js';
import { jobTimeoutMs } from './pi-role-session.js';
import { fingerprint } from './trace.js';
import { digestFor } from './v2-artifact.js';
import { entryV2, jsMime, planPath, planValid, qaPath, qaValid, runtimeV2, shotPath } from './web/v2-contract.js';
import { validateScene } from './web/scene-contract.js';

const origin = process.env.APP_ORIGIN ?? 'http://localhost:8080';
const endpoint = process.env.G3_TEST_ENDPOINT ?? origin;
const canonicalHost = new URL(origin).host;
const api = '/api/v1';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function call(path, { cookie, method = 'GET', key, json, body, mime, host = canonicalHost, requestOrigin = origin } = {}) {
  const url = new URL(endpoint + path);
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const payload = json === undefined ? body : Buffer.from(JSON.stringify(json));
  return new Promise((resolve, reject) => {
    const req = send(url, { method, agent: false, signal: AbortSignal.timeout(25_000),
      headers: { Host: host, Origin: requestOrigin, ...(cookie && { Cookie: cookie }),
        ...(key && { 'Idempotency-Key': key }),
        ...(payload && { 'Content-Length': payload.length, 'Content-Type': mime ?? 'application/json' }) },
    }, async (res) => {
      try {
        if (res.statusCode >= 300 && res.statusCode < 400) throw new Error(`Unexpected redirect for ${method} ${path}`);
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        const data = res.headers['content-type']?.startsWith('application/json') ? JSON.parse(bytes) : null;
        resolve({ status: res.statusCode, headers: res.headers, data, bytes });
      } catch (error) { res.destroy(); reject(error); }
    });
    req.on('error', reject);
    req.end(payload);
  });
}
const expect = (reply, status) => {
  assert.equal(reply.status, status, `${reply.data?.error?.code ?? 'unexpected status'} ${reply.headers['x-request-id'] ?? ''}`);
  return reply;
};
async function register(displayName) {
  const reply = expect(await call(`${api}/auth/register`, { method: 'POST', json: {
    email: `${randomUUID()}@example.test`, password: randomUUID(), displayName,
  } }), 201);
  return reply.headers['set-cookie'][0].split(';')[0];
}
async function uploadPng(cookie) {
  const pixels = Buffer.from(Array.from({ length: 64 }, (_, index) =>
    index % 8 < 5 ? [36, 103, 189] : [242, 139, 30]).flat());
  const image = await sharp(pixels, { raw: { width: 8, height: 8, channels: 3 } }).png().toBuffer();
  const { artifactId, uploadUrl } = expect(await call(`${api}/uploads`, { cookie, method: 'POST', key: randomUUID(),
    json: { filename: 'postal-bird-fixture.png', mimeType: 'image/png', size: image.length, sha256: sha(image) } }), 201).data;
  expect(await call(uploadUrl, { cookie, method: 'PUT', mime: 'image/png', body: image }), 204);
  return expect(await call(`${api}/uploads/${artifactId}/complete`, { cookie, method: 'POST' }), 200).data.artifact;
}
const privateFile = (path) => [planPath, qaPath].includes(path) || shotPath.test(path);
const playableFile = (path) => path === entryV2 || path === planPath || path.startsWith('modules/') ||
  (path.startsWith('assets/') && path !== 'assets/cover.png');
function checkFile({ headers, bytes }, file) {
  assert.equal(bytes.length, file.size);
  assert.equal(Number(headers['content-length']), file.size);
  assert.equal(sha(bytes), file.sha256);
  assert.equal(headers['content-type'].split(';')[0], file.mimeType === jsMime ? 'application/octet-stream' : file.mimeType);
  if (file.mimeType === jsMime) {
    assert.equal(headers['content-disposition'], 'attachment');
    assert.equal(headers['x-content-type-options'], 'nosniff');
  }
}

// Run against the same Compose project's running app and SQLite volume after seeding legacy demos.
test('legacy published canvas bundles still resolve through Play', async () => {
  const db = openDatabase(process.env.SQLITE_PATH);
  try {
    const demos = db.prepare("SELECT id,current_version_id FROM games WHERE source_task_id IS NULL AND status='published'").all();
    assert.ok(demos.length >= 2, 'Seed the legacy demos before the generation regression.');
    for (const { id, current_version_id: versionId } of demos) {
      const play = expect(await call(`${api}/games/${id}/play`), 200).data;
      assert.equal(play.versionId, versionId);
      const manifest = expect(await call(play.manifestUrl), 200).data;
      assert.equal(manifest.runtime, 'canvas-2d-v1');
      assert.equal(manifest.schemaVersion, 1);
      assert.equal(manifest.entry, 'scene.json');
      const sprites = manifest.files.filter(({ path }) => path.startsWith('assets/') && path !== manifest.cover);
      for (const file of manifest.files) {
        const remote = expect(await call(`${play.bundleBaseUrl}${file.path}`), 200);
        checkFile(remote, file);
        if (file.path === manifest.entry) assert.ok(!validateScene(remote.data, sprites.map(({ path }) => path)));
      }
    }
  } finally { db.close(); }
});

test('Pi Create stores Chromium evidence and publishes the same verified playable bytes', { timeout: 2 * jobTimeoutMs + 180_000 }, async () => {
  expect(await call('/health/generation'), 200);
  const me = `${api}/auth/me`;
  assert.equal(expect(await call(me), 401).data.error.code, 'AUTH_REQUIRED');
  assert.equal(expect(await call(me, { host: 'wrong.example.test' }), 404).data.error.code, 'NOT_FOUND');
  const wrongOrigin = await call(`${api}/auth/register`, { method: 'POST', requestOrigin: 'https://wrong.example.test',
    json: { email: `${randomUUID()}@example.test`, password: randomUUID(), displayName: 'Wrong origin' } });
  assert.equal(expect(wrongOrigin, 403).data.error.code, 'BAD_ORIGIN');
  const cookie = await register('Generation writer');
  const other = await register('Separate player');
  const bird = await uploadPng(cookie);
  const cases = [
    { name: 'pearls', prompt: '蓝色海底游戏。用左右方向键移动潜艇，收集三枚金色珍珠获胜。10 秒内未收齐则失败。不要加入敌人。', loss: true },
    { name: 'aurora', artifact: bird, usage: 'Use the PNG as the moving postal bird player',
      prompt: 'Aurora Post. Steer the uploaded blue-and-orange bird to a single amber lighthouse on snowy ground to win. Use left and right arrow keys. No enemies, collectibles, walls or countdown. Draw my PNG as the moving player.' },
  ];
  const mainHashes = new Set();
  for (const { name, prompt, artifact, usage, loss } of cases) {
    const assets = artifact ? [{ artifactId: artifact.id, usage }] : [];
    const json = { prompt, assets };
    const key = randomUUID();
    if (artifact) expect(await call(`${api}/tasks`, { cookie: other, method: 'POST', key, json }), 404);
    const submit = () => call(`${api}/tasks`, { cookie, method: 'POST', key, json });
    const [first, replay] = await Promise.all([submit(), submit()]);
    const { taskId } = expect(first, 202).data;
    assert.deepEqual(expect(replay, 202).data, first.data);
    expect(await call(`${api}/tasks`, { cookie, method: 'POST', key, json: { ...json, prompt: `${prompt} Changed.` } }), 409);
    const path = `${api}/tasks/${taskId}`;
    expect(await call(path, { cookie: other }), 404);
    expect(await call(`${path}/steps`, { cookie: other }), 404);
    expect(await call(`${path}/preview`, { cookie: other }), 404);
    let task;
    const deadline = Date.now() + jobTimeoutMs + 30_000;
    do {
      task = expect(await call(path, { cookie }), 200).data;
      if (['succeeded','failed'].includes(task.status)) break;
      await sleep(1000);
    } while (Date.now() < deadline);
    const { steps } = expect(await call(`${path}/steps`, { cookie }), 200).data;
    console.log(JSON.stringify({ taskId, name, status: task.status, errorCode: task.error?.code,
      steps: steps.map(({ role, status, errorCode, startedAt, finishedAt }) => ({ role, status, errorCode, startedAt, finishedAt })) }));
    assert.equal(task.status, 'succeeded', task.error?.code);
    assert.ok(steps.filter(({ role }) => role === 'planner').length <= (artifact ? 6 : 5));
    assert.equal(steps.filter(({ role }) => role === 'generator').length, 1);
    assert.ok(steps.filter(({ role }) => role === 'repair').length <= 2);

    const { gameId, versionId } = task.result;
    const play = `${api}/games/${gameId}/play`;
    expect(await call(play), 404);
    expect(await call(`${api}/games/${gameId}/versions/${versionId}/bundle/${entryV2}`), 404);
    const preview = expect(await call(`${path}/preview`, { cookie }), 200).data;
    expect(await call(preview.manifestUrl), 401);
    expect(await call(preview.manifestUrl, { cookie: other }), 404);
    const manifest = expect(await call(preview.manifestUrl, { cookie }), 200).data;
    assert.equal(manifest.gameId, gameId);
    assert.equal(manifest.versionId, versionId);
    assert.equal(manifest.runtime, runtimeV2);
    assert.equal(manifest.schemaVersion, 2);
    assert.equal(manifest.entry, entryV2);
    assert.match(manifest.signature, /^[\w-]{43}$/);
    expect(await call(`${preview.bundleBaseUrl}readme.txt`, { cookie }), 404);
    const stored = new Map();
    for (const file of manifest.files) {
      const remote = expect(await call(`${preview.bundleBaseUrl}${file.path}`, { cookie }), 200);
      checkFile(remote, file);
      stored.set(file.path, remote);
    }
    for (const file of ['modules/main.js', qaPath, 'evidence/0-start.png']) {
      expect(await call(`${preview.bundleBaseUrl}${file}`, { cookie: other }), 404);
    }
    const plan = stored.get(planPath).data;
    const qa = stored.get(qaPath).data;
    const digest = digestFor(new Map([...stored].filter(([file]) => playableFile(file)).map(([file, { bytes }]) => [file, bytes])));
    assert.ok(planValid(plan, prompt, assets.map(({ artifactId }) => artifactId)));
    assert.ok(qaValid(qa, digest, plan.cases));
    const modes = new Set(plan.cases.flatMap(({ steps: actions }) => actions.map(({ mode }) => mode)));
    assert.ok(modes.has('keyboard') && modes.has('touch'));
    assert.deepEqual(stored.get('controls.json').data, { objective: plan.objective, controls: plan.controls });
    if (loss) assert.ok(qa.replay.some(({ outcome }) => outcome === 'lose'));
    if (artifact) {
      assert.equal(sha(stored.get(`assets/${artifact.id}.png`).bytes), artifact.sha256);
      assert.match(manifest.title, /Aurora Post/i);
    }
    for (const [index, evidence] of qa.replay.entries()) {
      for (const [checkpoint, hash] of [['start', evidence.start], ['progress', evidence.progress], ['end', evidence.end], ['idle', evidence.without]]) {
        if (!hash) continue;
        const { bytes } = stored.get(`evidence/${index}-${checkpoint}.png`);
        assert.equal(sha(bytes), hash);
        const { width, height, format } = await sharp(bytes).metadata();
        assert.deepEqual([width, height, format], [640, 360, 'png']);
      }
    }
    mainHashes.add(sha(stored.get('modules/main.js').bytes));

    const publish = (account) => call(`${api}/games/${gameId}/publish`, {
      method: 'POST', cookie: account, key: randomUUID(), json: { versionId },
    });
    expect(await publish(other), 404);
    const [one, two] = await Promise.all([publish(cookie), publish(cookie)]);
    assert.deepEqual(expect(one, 200).data, expect(two, 200).data);
    const publicVersion = expect(await call(play), 200).data;
    assert.equal(publicVersion.versionId, versionId);
    const publicManifest = expect(await call(publicVersion.manifestUrl), 200).data;
    assert.match(publicManifest.signature, /^[\w-]{43}$/);
    assert.deepEqual(publicManifest, { ...manifest, signature: publicManifest.signature, files: manifest.files.filter(({ path }) => !privateFile(path)) });
    for (const file of manifest.files) {
      const publicFile = await call(`${publicVersion.bundleBaseUrl}${file.path}`);
      if (privateFile(file.path)) expect(publicFile, 404);
      else {
        checkFile(expect(publicFile, 200), file);
        assert.deepEqual(publicFile.bytes, stored.get(file.path).bytes);
      }
    }
    const db = openDatabase(process.env.SQLITE_PATH);
    try {
      assert.equal(db.prepare('SELECT count(*) AS n FROM publish_records WHERE version_id=?').get(versionId).n, 1);
      const evidenceEvents = db.prepare(`SELECT c.stage,c.input_sha,c.event_id,e.details FROM generation_checkpoints c
        JOIN trace_events e ON e.id=c.event_id WHERE c.task_id=? AND e.status='succeeded' ORDER BY c.event_id`).all(taskId);
      const perception = evidenceEvents.find(({ stage }) => stage === 'perception_0');
      assert.equal(Boolean(perception), Boolean(artifact));
      const qaInput = artifact ? fingerprint(['asset-visibility-v1', digest]) : digest;
      const verified = evidenceEvents.find(({ stage, input_sha }) => /^qa_[0-2]$/.test(stage) && input_sha === qaInput);
      assert.ok(verified, 'The published bytes must match a successful browser checkpoint');
      if (artifact) {
        assert.ok(perception.event_id < verified.event_id);
        const { visible } = JSON.parse(verified.details);
        assert.equal(visible.length, 1);
        assert.equal(visible[0].assetId, artifact.id);
        assert.ok(visible[0].changed >= 24);
        assert.ok(stored.has(visible[0].path));
      }
      assert.ok(evidenceEvents.find(({ stage }) => stage === 'draft_commit').event_id > verified.event_id);
      const calls = db.prepare("SELECT phase,details FROM trace_events WHERE task_id=? AND role='model' AND status='succeeded'").all(taskId);
      assert.ok(calls.some(({ phase }) => /^code_\d+$/.test(phase)));
      for (const { details } of calls) {
        const { metrics } = JSON.parse(details);
        assert.equal(metrics.requests, 1);
        assert.equal(metrics.turns, 1);
        assert.equal(metrics.toolEnds, 1);
        assert.equal(metrics.toolErrors, 0);
      }
    } finally { db.close(); }
    console.log(JSON.stringify({ taskId, gameId, versionId, digest, outcomes: qa.replay.map(({ outcome }) => outcome) }));
  }
  assert.equal(mainHashes.size, cases.length);
});
