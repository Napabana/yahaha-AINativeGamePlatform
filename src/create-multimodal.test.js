import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import sharp from 'sharp';
import { createApp } from './app.js';
import { bundlePath } from './bundles.js';
import { frameRecord, readRules, rulesLimit } from './create-media.js';
import { checkVisibleAssets, perceptionContract, perceptionPrompt, perceptionSources, publicObservationInput } from './create-perception.js';
import { migrate, openDatabase } from './db.js';
import { sha256 } from './http.js';
import { runPiRole } from './pi-role-session.js';
import { digestFor } from './v2-artifact.js';

const origin = 'http://localhost:8080';
const uploads = '/api/v1/uploads';
const png = (color, width = 32, height = 24) => sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer();

test('mixed Create uploads are byte-exact, owner-bound, confirmed and subject to the task quota', async (t) => {
  const db = openDatabase(':memory:');
  migrate(db);
  const objects = new Map();
  const storage = {
    bucket: 'private', async check() {},
    async putObject(key, mime, bytes) { if (objects.has(key)) return false; objects.set(key, { mime, bytes }); return true; },
    async readObject(key, mime, cap) {
      const object = objects.get(key);
      return object?.mime === mime && object.bytes.length <= cap ? { bytes: object.bytes } : null;
    },
    async putImage(key, bytes) { return this.putObject(key, 'image/png', bytes); },
    async readImage(key, cap) { return this.readObject(key, 'image/png', cap); },
  };
  const model = { endpoint: 'http://127.0.0.1:1/v1/responses', name: 'gpt-6.2-sol', getKey: () => 'test-key' };
  const app = createApp({ db, storage, appOrigin: origin, runtimeOrigin: 'http://127.0.0.1:8081', checkDatabase() {}, model,
    manifestKey: '0'.repeat(64), manifestKeyId: 'test', closeDependencies: () => db.close() });
  t.after(() => app.close());
  const call = (url, { method = 'POST', cookie, key, mime, payload } = {}) => app.inject({ method, url, payload, headers: {
    host: 'localhost:8080', origin, ...(cookie && { cookie }), ...(key && { 'idempotency-key': key }),
    ...(mime && { 'content-type': mime, 'content-length': payload.length }),
  } });
  async function account(name) {
    const reply = await call('/api/v1/auth/register', { payload: { email: `${name}@example.test`, displayName: name, password: randomUUID() } });
    assert.equal(reply.statusCode, 201);
    return reply.headers['set-cookie'].split(';')[0];
  }
  const owner = await account('owner');
  const other = await account('other');
  async function reserve(bytes, filename = 'rules.json', mimeType = 'application/json') {
    const reply = await call(uploads, { cookie: owner, key: randomUUID(), payload: { filename, mimeType, size: bytes.length, sha256: sha256(bytes) } });
    assert.equal(reply.statusCode, 201, reply.body);
    return reply.json();
  }
  const bytes = Buffer.from('{ "rule": "跑到终点" }\n');
  const sprite = await png('teal');
  const first = await reserve(bytes);
  const next = await reserve(Buffer.from('Second file'), 'rules.txt', 'text/plain');
  const bad = await reserve(Buffer.from('{'));
  const image = await reserve(sprite, 'player.png', 'image/png');
  const complete = (ticket, cookie) => call(`${uploads}/${ticket.artifactId}/complete`, { cookie });
  const put = (ticket, payload, cookie = owner, mime = 'application/json') => call(ticket.uploadUrl, { method: 'PUT', cookie, payload, mime });
  const task = (files, cookie = owner, key = randomUUID(), assets = []) => call('/api/v1/tasks', { cookie, key, payload: {
    prompt: 'Make a game with a finish line.', assets, references: files.map(({ artifactId }) => ({ artifactId, usage: 'Game rules' })),
  } });
  assert.equal((await complete(first, owner)).statusCode, 409);
  assert.equal((await put(first, bytes, other)).statusCode, 404);
  assert.equal((await task([first])).statusCode, 409);
  assert.equal((await put(bad, Buffer.from('{'))).json().error.code, 'INVALID_RULES');
  assert.equal((await put(first, Buffer.alloc(bytes.length))).json().error.code, 'UPLOAD_MISMATCH');
  assert.equal((await put(first, bytes)).statusCode, 204);
  assert.equal((await complete(first, other)).statusCode, 404);
  const confirmed = await complete(first, owner);
  assert.equal(confirmed.statusCode, 200);
  assert.deepEqual(confirmed.json().artifact, { id: first.artifactId, mimeType: 'application/json', size: bytes.length,
    sha256: sha256(bytes), width: null, height: null, status: 'ready' });
  assert.equal((await put(next, Buffer.from('Second file'), owner, 'text/plain')).statusCode, 204);
  assert.equal((await complete(next, owner)).statusCode, 200);
  assert.equal((await task([first, next])).statusCode, 400);
  assert.equal((await task([first], other)).statusCode, 404);
  assert.equal((await put(image, sprite, owner, 'image/png')).statusCode, 204);
  assert.equal((await complete(image, owner)).statusCode, 200);
  const key = randomUUID();
  const assets = [{ artifactId: image.artifactId, usage: 'Player sprite' }];
  const created = await task([first], owner, key, assets);
  model.getKey = () => undefined;
  assert.equal(created.statusCode, 202, created.body);
  assert.deepEqual((await task([first], owner, key, assets)).json(), created.json());
  const { taskId } = created.json();
  assert.equal(db.prepare('SELECT artifact_id FROM task_references WHERE task_id=?').get(taskId).artifact_id, first.artifactId);
  assert.equal(db.prepare('SELECT artifact_id FROM task_assets WHERE task_id=?').get(taskId).artifact_id, image.artifactId);
});

test('strict rules and chronological source frames reject malformed input', async () => {
  assert.equal(readRules(Buffer.from('a'.repeat(rulesLimit)), 'text/plain').length, rulesLimit);
  for (const bytes of [Buffer.from([0xc0, 0xaf]), Buffer.from('x\0'), Buffer.alloc(rulesLimit + 1, 65)]) {
    assert.throws(() => readRules(bytes, 'text/plain'), /INVALID_RULES/);
  }
  assert.throws(() => readRules(Buffer.from('{"bad":}'), 'application/json'), /INVALID_RULES/);
  const jpeg = (await sharp(await png('teal')).jpeg().toBuffer()).toString('base64');
  const record = (times) => Buffer.from(JSON.stringify({ version: 1, durationMs: 2000, frames: times.map((atMs) => ({ atMs, jpeg })) }));
  assert.deepEqual(frameRecord(record([0, 720, 1440])).frames.map(({ atMs }) => atMs), [0, 720, 1440]);
  for (const times of [[0, 0], [1000, 0], [2001], [], [0, 1, 2, 3]]) assert.throws(() => frameRecord(record(times)), /INVALID_VIDEO/);
  const id = randomUUID();
  const bytes = record([0, 720, 1440]);
  const refs = [{ id, original_mime: 'video/mp4', usage: 'Movement reference', sha256: sha256(bytes), size: bytes.length }];
  const { sources, images } = await perceptionSources({ rows: [], references: refs, readReference: async () => ({ bytes }),
    signal: new AbortController().signal });
  assert.equal(images.length, 3);
  assert.deepEqual(sources.map(({ source, atMs }) => [source, atMs]), [[`${id}:1`, 0], [`${id}:2`, 720], [`${id}:3`, 1440]]);
  const observations = publicObservationInput({ visual: sources.map(() => ({ observations: ['Turns left'] })), rules: [] }, sources);
  assert.ok(!JSON.stringify(observations).includes(id));
  assert.ok(!JSON.stringify(observations).includes(jpeg));
  assert.equal(bundlePath(`assets/${id}.mp4`, false), false);
  assert.equal(bundlePath('references/rules.json', true), false);
});

test('only perception sends verified image bytes and a checkpoint binds the exact bytes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'yahaha-multimodal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const original = await png('#07a9a0');
  const id = randomUUID();
  const { images, sources } = await perceptionSources({ rows: [{ id, usage: 'Player', size: original.length, sha256: sha256(original) }],
    references: [], readAsset: async () => original, signal: new AbortController().signal });
  const contract = perceptionContract(sources);
  assert.equal(contract.validate({ visual: [{ source: 'wrong', observations: ['Teal'] }], rules: [] }), false);
  const result = { visual: [{ source: id, observations: ['Teal player'] }], rules: [] };
  const requestBodies = [];
  let toolResult = result;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    requestBodies.push(JSON.parse(options.body));
    const response = { type: 'response.completed', response: { status: 'completed', output: [{ type: 'function_call',
      name: 'submit_result', call_id: 'call_test', arguments: JSON.stringify(toolResult) }] } };
    return new Response(`data: ${JSON.stringify(response)}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const options = { companyModel: { endpoint: 'http://127.0.0.1:1/v1/responses', name: 'gpt-6.2-sol', getKey: () => 'synthetic-key' },
    taskDir: dir, role: 'perception_0', input: { sources }, images, systemPrompt: perceptionPrompt,
    tool: { name: 'submit_result', description: 'Submit observations.', ...contract } };
  assert.deepEqual((await runPiRole(options)).result, result);
  assert.equal((await runPiRole(options)).resumed, true);
  const altered = await sharp(await png('red')).jpeg().toBuffer();
  await assert.rejects(runPiRole({ ...options, images: [altered] }), { code: 'CHECKPOINT_INVALID' });
  await assert.rejects(runPiRole({ ...options, role: 'planner_0' }), { code: 'ROLE_INPUT' });
  const { input, store } = requestBodies[0];
  assert.equal(store, false);
  assert.equal(requestBodies.length, 1);
  assert.equal(input[0].content[0].type, 'input_text');
  assert.equal(input[0].content[1].type, 'input_image');
  assert.equal(input[0].content[1].image_url, `data:image/jpeg;base64,${images[0].toString('base64')}`);
  assert.doesNotMatch(await readFile(join(dir, 'role-perception_0.json'), 'utf8'), /base64|synthetic-key/);
  const cue = 'Private reference sentinel text';
  const planner = { ...options, role: 'planner_0', input: { observations: { visual: [], rules: [cue] } }, images: undefined,
    tool: { ...options.tool, validate: (value) => typeof value.title === 'string' } };
  toolResult = { title: cue.toUpperCase() };
  await assert.rejects(runPiRole(planner), { code: 'ROLE_TOOL_FIELD' });
  toolResult = { title: 'Finish Line' };
  assert.deepEqual((await runPiRole(planner)).result, toolResult);
  assert.equal(typeof requestBodies[1].input[0].content, 'string');
  assert.ok(!requestBodies[1].input[0].content.includes('base64'));
});

test('pixel comparison catches an image that was packaged but never rendered', async () => {
  const id = randomUUID();
  const asset = { id, width: 32, height: 24 };
  const assetPath = `assets/${id}.png`;
  const files = new Map([['plan.json', Buffer.from('{"cases":[{"steps":[]}]}')], [assetPath, await png('teal')]]);
  const build = { files, digest: digestFor(files) };
  const path = 'evidence/0-start.png';
  const baselineFrame = await png('teal', 640, 360);
  const omittedFrame = await png('black', 640, 360);
  const baseline = { images: [[path, baselineFrame.toString('base64')]] };
  const check = (image) => checkVisibleAssets({ build, assets: [asset], baseline, signal: new AbortController().signal,
    async replay(job) {
      assert.notEqual(job.digest, build.digest);
      const variantImage = Buffer.from(new Map(job.files).get(assetPath), 'base64');
      assert.equal((await sharp(variantImage).stats()).channels[3].max, 0);
      return { error: 'NO_FRAME_PROGRESS', scenario: 0, evidence: { frames: [[path, image.toString('base64')]] } };
    },
  });
  assert.equal((await check(omittedFrame)).evidence[0].changed, 640 * 360);
  assert.deepEqual(await check(baselineFrame), { issue: 'ASSET_NOT_VISIBLE', assetId: id });
});
