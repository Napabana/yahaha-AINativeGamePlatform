import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import sharp from 'sharp';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { checkDatabase, loadMigrations, migrate, openDatabase } from './db.js';
import { iso, sha256 } from './http.js';
import { openStorage } from './storage.js';

const prefix = '/api/v1';
const up = `${prefix}/uploads`;
const auth = `${prefix}/auth`;
function expectError(response, status, code) {
  assert.equal(response.status, status, code);
  assert.equal(response.body.error.code, code);
  assert.equal(response.body.error.requestId, response.headers['x-request-id']);
  assert.equal(response.headers['cache-control'], 'no-store');
}

function http(port, host, path, { method = 'GET', headers = {}, body, json } = {}) {
  if (json !== undefined) {
    body = Buffer.from(JSON.stringify(json));
    headers = { 'Content-Type': 'application/json', ...headers };
  }
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method, agent: false,
      headers: { Host: host, ...(body ? { 'Content-Length': body.length } : {}), ...headers },
      signal: AbortSignal.timeout(20_000),
    }, async (res) => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        const text = Buffer.concat(chunks).toString('utf8');
        const data = res.headers['content-type']?.startsWith('application/json') ? JSON.parse(text) : text;
        resolve({ status: res.statusCode, headers: res.headers, body: data });
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.end(body);
  });
}

function sessionCookie(response, secure) {
  const cookie = response.headers['set-cookie']?.[0] ?? '';
  assert.ok(/^yh_session=[A-Za-z0-9_-]{43};/.test(cookie), 'expected token cookie');
  assert.ok(/; Max-Age=604800; Path=\/; HttpOnly; SameSite=Lax/.test(cookie), 'expected session attributes');
  assert.equal(/; Secure(?:;|$)/.test(cookie), secure);
  assert.ok(!/; Domain=/i.test(cookie), 'cookie must be host-only');
  return cookie.split(';')[0];
}

function declaration(bytes, filename, mimeType) {
  return { filename, mimeType, size: bytes.length, sha256: sha256(bytes) };
}

async function objectRequest(storage, command) {
  try {
    return await storage.client.send(command, { abortSignal: AbortSignal.timeout(8000) });
  } catch (error) {
    throw new Error(`Fixture S3 operation failed, HTTP ${error.$metadata?.httpStatusCode ?? 'unavailable'}`);
  }
}

async function directRead(storage, key) {
  const result = await objectRequest(storage, new GetObjectCommand({ Bucket: storage.bucket, Key: key }));
  assert.equal(result.ContentType, 'image/png');
  const bytes = Buffer.from(await result.Body.transformToByteArray());
  assert.equal(result.ContentLength, bytes.length);
  return bytes;
}

test('G2 real HTTP, independent accounts, private MinIO and SQLite reopen', { timeout: 150_000 }, async (t) => {
  const config = loadConfig();
  const host = new URL(config.appOrigin).host;
  const secure = config.appOrigin.startsWith('https:');
  const deployed = await http(8080, host, '/auth');
  assert.equal(deployed.status, 200);
  assert.match(deployed.body, /autocomplete="current-password"/);
  assert.match(deployed.headers['content-security-policy'], /connect-src 'self'/);
  expectError(await http(8080, host, `${auth}/me`), 401, 'AUTH_REQUIRED');

  const dir = mkdtempSync(join(tmpdir(), 'yahaha-g2-'));
  const sqlite = join(dir, 'integration.sqlite');
  const migrations = loadMigrations();
  let db, storage, app, port;
  t.after(async () => {
    try { await app?.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  async function start(expectedMigrations) {
    db = openDatabase(sqlite);
    storage = openStorage(config.storage);
    app = createApp({ ...config, db, storage, checkDatabase: () => checkDatabase(db, migrations),
      closeDependencies: () => { storage.close(); db.close(); } });
    assert.equal(migrate(db, migrations), expectedMigrations);
    await app.listen({ host: '127.0.0.1', port: 0 });
    port = app.server.address().port;
    assert.equal((await http(port, host, '/health/ready')).status, 200);
  }
  await start(migrations.length);
  const call = (path, options) => http(port, host, path, options);
  const post = (path, json, cookie, headers = {}) => call(path, { method: 'POST', json, headers: {
    Origin: config.appOrigin, ...(cookie ? { Cookie: cookie } : {}), ...headers,
  } });
  const id = randomUUID();
  const A = { email: `a-${id}@example.test`, password: randomBytes(22).toString('base64url'), displayName: ' Arcade A ' };
  const B = { email: `b-${id}@example.test`, password: randomBytes(22).toString('base64url'), displayName: 'Arcade B' };
  const creds = ({ email, password }) => ({ email, password });
  const me = (cookie) => call(`${auth}/me`, { headers: { Cookie: cookie } });
  const register = `${auth}/register`;
  const login = `${auth}/login`;
  const logout = `${auth}/logout`;
  const content = (ticket, cookie, bytes, mimeType, origin = config.appOrigin) => call(ticket.uploadUrl, {
    method: 'PUT', body: bytes, headers: { Origin: origin, Cookie: cookie, 'Content-Type': mimeType },
  });
  const complete = (ticket, cookie, body, headers) => post(`${up}/${ticket.artifactId}/complete`, body, cookie, headers);
  const reserve = (cookie, input, key = randomUUID()) => post(up, input, cookie, { 'Idempotency-Key': key });

  expectError(await call(register, { method: 'POST', json: A }), 403, 'BAD_ORIGIN');
  expectError(await post(register, A, null, { Origin: config.runtimeOrigin }), 403, 'BAD_ORIGIN');
  expectError(await post(register, { ...A, role: 'admin' }), 400, 'INVALID_INPUT');
  expectError(await post(register, { ...A, email: 'no-address' }), 400, 'INVALID_INPUT');
  expectError(await post(register, { ...A, password: 'short' }), 400, 'WEAK_PASSWORD');
  expectError(await post(register, { ...A, password: 'x'.repeat(129) }), 400, 'WEAK_PASSWORD');
  expectError(await call(register, { method: 'POST', headers: { Origin: config.appOrigin, 'Content-Type': 'application/json' }, body: Buffer.from('{') }), 400, 'INVALID_INPUT');
  assert.equal((await call('/create')).headers.location, '/auth');

  const [registered, second] = await Promise.all([post(register, { ...A, email: ` ${A.email.toUpperCase()} ` }), post(register, B)]);
  assert.equal(registered.status, 201);
  assert.equal(second.status, 201);
  const a = registered.body.user;
  const b = second.body.user;
  assert.deepEqual(a, { id: a.id, email: A.email, displayName: 'Arcade A' });
  assert.deepEqual(b, { id: b.id, email: B.email, displayName: B.displayName });
  assert.notEqual(a.id, b.id);
  const initialCookie = sessionCookie(registered, secure);
  const bc = sessionCookie(second, secure);
  assert.ok(initialCookie !== bc, 'each browser has an independent session');
  assert.equal((await call('/create', { headers: { Cookie: initialCookie } })).status, 200);
  expectError(await http(port, new URL(config.runtimeOrigin).host, `${auth}/me`, { headers: { Cookie: initialCookie } }), 404, 'NOT_FOUND');
  expectError(await post(register, A), 409, 'EMAIL_EXISTS');
  expectError(await post(login, { ...creds(A), password: B.password }), 401, 'INVALID_CREDENTIALS');
  const signedIn = await post(login, creds(A), initialCookie);
  assert.equal(signedIn.status, 200);
  const ac = sessionCookie(signedIn, secure);
  assert.ok(ac !== initialCookie, 'login rotates the session');
  expectError(await me(initialCookie), 401, 'AUTH_REQUIRED');
  assert.deepEqual((await me(ac)).body, { user: a });
  assert.deepEqual((await me(bc)).body, { user: b });
  const token = ac.split('=')[1];
  assert.ok(db.prepare('SELECT 1 FROM sessions WHERE token_hash = ? AND user_id = ?').get(sha256(token), a.id));
  assert.ok(!db.prepare('SELECT 1 FROM sessions WHERE token_hash = ?').get(token));
  assert.ok(db.prepare('SELECT password_hash FROM users WHERE id = ?').get(a.id).password_hash !== A.password);
  const throttled = { email: `limit-${id}@example.test`, password: A.password };
  for (let index = 0; index < 8; index += 1) expectError(await post(login, throttled), 401, 'INVALID_CREDENTIALS');
  const limited = await post(login, throttled);
  expectError(limited, 429, 'RATE_LIMIT');
  assert.ok(Number(limited.headers['retry-after']) > 0);
  t.diagnostic('AUTH-01 verified independent accounts, host and origin gates, cookie attributes, rotation and login rate limit');

  const png = await sharp({ create: { width: 16, height: 12, channels: 4, background: '#ad8aff' } }).png().toBuffer();
  const jpeg = await sharp({ create: { width: 1600, height: 800, channels: 3, background: '#adfa8f' } })
    .withMetadata({ orientation: 6 }).jpeg().toBuffer();
  const pngInput = declaration(png, 'Sprite.PNG', 'image/png');
  const jpgInput = declaration(jpeg, 'Background.JPEG', 'image/jpeg');
  const key = randomUUID();
  const [first, replay, parallelB] = await Promise.all([reserve(ac, pngInput, key), reserve(ac, pngInput, key), reserve(bc, jpgInput, key)]);
  assert.equal(first.status, 201);
  assert.equal(replay.status, 201);
  assert.equal(parallelB.status, 201);
  const at = first.body;
  const bt = parallelB.body;
  assert.deepEqual(replay.body, at);
  assert.notEqual(at.artifactId, bt.artifactId);
  assert.equal(at.uploadUrl, `${up}/${at.artifactId}/content`);
  assert.ok(Math.abs(Date.parse(at.expiresAt) - Date.now() - 30 * 60_000) < 15_000);
  expectError(await reserve(ac, { ...pngInput, filename: 'Other.png' }, key), 409, 'IDEMPOTENCY_CONFLICT');
  expectError(await reserve(null, pngInput), 401, 'AUTH_REQUIRED');
  expectError(await reserve(ac, { ...pngInput, ownerId: b.id }), 400, 'INVALID_INPUT');
  expectError(await reserve(ac, pngInput, 'short'), 400, 'INVALID_INPUT');
  expectError(await reserve(ac, { ...pngInput, filename: 'Sprite.jpg' }), 415, 'UNSUPPORTED_MEDIA');
  expectError(await reserve(ac, { ...pngInput, size: 5 * 1024 * 1024 + 1 }), 413, 'PAYLOAD_TOO_LARGE');
  expectError(await content(at, bc, png, pngInput.mimeType), 404, 'NOT_FOUND');
  expectError(await complete(at, bc), 404, 'NOT_FOUND');
  expectError(await complete(bt, ac), 404, 'NOT_FOUND');
  expectError(await complete(at), 401, 'AUTH_REQUIRED');
  expectError(await complete(at, ac, {}), 400, 'INVALID_INPUT');
  expectError(await complete(at, ac), 409, 'UPLOAD_NOT_READY');
  expectError(await content(at, ac, png, pngInput.mimeType, config.runtimeOrigin), 403, 'BAD_ORIGIN');
  expectError(await content(at, ac, png, 'image/jpeg'), 415, 'UNSUPPORTED_MEDIA');
  expectError(await content(at, ac, Buffer.alloc(5 * 1024 * 1024 + 1), pngInput.mimeType), 413, 'PAYLOAD_TOO_LARGE');
  const altered = Buffer.from(png);
  altered[altered.length - 1] ^= 1;
  expectError(await content(at, ac, altered, pngInput.mimeType), 409, 'UPLOAD_MISMATCH');

  const [aPut, aPutAgain, bPut] = await Promise.all([
    content(at, ac, png, pngInput.mimeType), content(at, ac, png, pngInput.mimeType), content(bt, bc, jpeg, jpgInput.mimeType),
  ]);
  for (const result of [aPut, aPutAgain, bPut]) assert.equal(result.status, 204);
  const rows = db.prepare('SELECT * FROM artifacts WHERE id = ?');
  const ar = rows.get(at.artifactId);
  const br = rows.get(bt.artifactId);
  assert.equal(ar.owner_id, a.id);
  assert.equal(br.owner_id, b.id);
  assert.equal(ar.storage_key, `uploads/${a.id}/${ar.id}/image.png`);
  assert.equal(br.storage_key, `uploads/${b.id}/${br.id}/image.png`);
  assert.equal(ar.status, 'staged');
  assert.equal(br.status, 'staged');

  // Emulate an interruption after MinIO accepted PUT and before SQLite staged it.
  db.prepare("UPDATE artifacts SET status='reserved', mime_type=NULL, size=NULL, sha256=NULL, width=NULL, height=NULL WHERE id=?").run(ar.id);
  assert.equal((await content(at, ac, png, pngInput.mimeType)).status, 204);
  const [aComplete, aCompleteAgain, bComplete] = await Promise.all([complete(at, ac), complete(at, ac), complete(bt, bc)]);
  for (const result of [aComplete, aCompleteAgain, bComplete]) assert.equal(result.status, 200);
  assert.deepEqual(aComplete.body, aCompleteAgain.body);
  for (const [row, result, width, height] of [[ar, aComplete, 16, 12], [br, bComplete, 512, 1024]]) {
    const bytes = await directRead(storage, row.storage_key);
    const metadata = await sharp(bytes).metadata();
    assert.equal(metadata.format, 'png');
    assert.equal(metadata.exif, undefined);
    assert.equal(metadata.icc, undefined);
    assert.equal(metadata.width, width);
    assert.equal(metadata.height, height);
    assert.deepEqual(result.body, { artifact: { id: row.id, mimeType: 'image/png', size: bytes.length, sha256: sha256(bytes), width, height, status: 'ready' } });
    assert.equal(rows.get(row.id).sha256, sha256(bytes));
  }
  const anonymous = await fetch(`${config.storage.endpoint}/${ar.bucket}/${ar.storage_key}`, { signal: AbortSignal.timeout(5000) });
  assert.equal(anonymous.status, 403);
  await anonymous.body?.cancel();
  expectError(await content(at, ac, altered, pngInput.mimeType), 409, 'UPLOAD_MISMATCH');
  assert.equal((await content(at, ac, png, pngInput.mimeType)).status, 204);
  t.diagnostic('UP-01/OWN-01 verified two owners, concurrent reservation and submission, real PutObject and GetObject, and PNG/JPEG normalization');

  const tooManyPixels = await sharp({ create: { width: 2001, height: 2000, channels: 3, background: '#111111' } }).png().toBuffer();
  for (const bytes of [Buffer.from('not an image'), png.subarray(0, 16), tooManyPixels]) {
    const ticket = await reserve(ac, declaration(bytes, 'invalid.png', 'image/png'));
    assert.equal(ticket.status, 201);
    expectError(await content(ticket.body, ac, bytes, 'image/png'), 422, 'INVALID_IMAGE');
    expectError(await complete(ticket.body, ac), 409, 'UPLOAD_NOT_READY');
  }
  const expires = await reserve(ac, pngInput);
  assert.equal(expires.status, 201);
  db.prepare('UPDATE artifacts SET expires_at = ? WHERE id = ?').run(iso(Date.now() - 1000), expires.body.artifactId);
  expectError(await content(expires.body, ac, png, pngInput.mimeType), 404, 'NOT_FOUND');
  expectError(await complete(expires.body, ac), 404, 'NOT_FOUND');

  // Fault injection applies solely to the random fixture DB/object in this test.
  const updateKey = db.prepare('UPDATE artifacts SET storage_key = ? WHERE id = ?');
  updateKey.run(`uploads/${a.id}/${ar.id}/missing.png`, ar.id);
  expectError(await complete(at, ac), 502, 'ARTIFACT_UNAVAILABLE');
  updateKey.run(ar.storage_key, ar.id);
  const before = await directRead(storage, ar.storage_key);
  await objectRequest(storage, new PutObjectCommand({ Bucket: ar.bucket, Key: ar.storage_key,
    ContentType: 'image/png', Body: altered }));
  try {
    expectError(await complete(at, ac), 502, 'ARTIFACT_INTEGRITY');
  } finally {
    await objectRequest(storage, new PutObjectCommand({ Bucket: ar.bucket, Key: ar.storage_key,
      ContentType: 'image/png', Body: before }));
  }

  await app.close();
  app = undefined;
  await start(0);
  assert.deepEqual((await me(ac)).body, { user: a });
  assert.deepEqual((await me(bc)).body, { user: b });
  assert.deepEqual((await complete(at, ac)).body, aComplete.body);
  assert.deepEqual((await complete(bt, bc)).body, bComplete.body);
  assert.deepEqual((await reserve(ac, pngInput, key)).body, at);
  expectError(await post(logout, undefined, ac, { Origin: config.runtimeOrigin }), 403, 'BAD_ORIGIN');
  assert.equal((await me(ac)).status, 200);
  const out = await post(logout, undefined, ac);
  assert.equal(out.status, 204);
  assert.ok(/^yh_session=; Max-Age=0; Path=\/; HttpOnly; SameSite=Lax/.test(out.headers['set-cookie']?.[0] ?? ''));
  assert.equal((await post(logout, undefined, ac)).status, 204);
  expectError(await me(ac), 401, 'AUTH_REQUIRED');
  assert.equal((await call('/create', { headers: { Cookie: ac } })).headers.location, '/auth');
  assert.deepEqual((await me(bc)).body, { user: b });
  t.diagnostic('Verified SQLite reopen with sessions and idempotency, MinIO reread, rejected uploads and isolated logout');
});
