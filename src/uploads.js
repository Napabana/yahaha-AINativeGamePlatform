import { randomUUID } from 'node:crypto';
import { ApiError, emptyBody, fields, invalid, iso, notFound, sha256, transaction } from './http.js';
import { normalizeImage, pngLimit, rawLimit } from './images.js';

const path = '/api/v1/uploads';
const expiresIn = 30 * 60_000;
const replayFor = 24 * 60 * 60_000;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const notReady = () => new ApiError(409, 'UPLOAD_NOT_READY', 'Upload the original image first.');
const mismatch = () => new ApiError(409, 'UPLOAD_MISMATCH', 'The bytes do not match the reserved image.');
const unsupported = () => new ApiError(415, 'UNSUPPORTED_MEDIA', 'Use a PNG or JPEG with a matching filename extension and content type.');
const integrity = () => new ApiError(502, 'ARTIFACT_INTEGRITY', 'Stored image failed verification.');
const missing = () => new ApiError(502, 'ARTIFACT_UNAVAILABLE', 'Stored image is missing.');

export function registerUploads(app, { db, storage, origin, authenticated, limit }) {
  const findUpload = db.prepare('SELECT * FROM artifacts WHERE id = ? AND owner_id = ?');
  const insertUpload = db.prepare(`INSERT INTO artifacts
    (id, owner_id, kind, status, bucket, storage_key, original_mime, original_size, original_sha256, created_at, expires_at)
    VALUES (?, ?, 'upload', 'reserved', ?, ?, ?, ?, ?, ?, ?)`);
  const stage = db.prepare(`UPDATE artifacts SET status = 'staged', mime_type = 'image/png', size = ?, sha256 = ?, width = ?, height = ?
    WHERE id = ? AND owner_id = ? AND status = 'reserved' AND expires_at > ?`);
  const ready = db.prepare("UPDATE artifacts SET status = 'ready' WHERE id = ? AND owner_id = ? AND status = 'staged' AND expires_at > ?");
  const findKey = db.prepare("SELECT * FROM idempotency_keys WHERE owner_id = ? AND operation = 'reserve-upload' AND key = ? AND expires_at > ?");
  const removeExpiredKey = db.prepare("DELETE FROM idempotency_keys WHERE owner_id = ? AND operation = 'reserve-upload' AND key = ? AND expires_at <= ?");
  const saveKey = db.prepare("INSERT INTO idempotency_keys VALUES (?, 'reserve-upload', ?, ?, ?, 201, ?)");
  const locks = new Map();

  async function serial(id, action) {
    const previous = locks.get(id);
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    locks.set(id, current);
    try {
      await previous;
      return await action();
    } finally {
      if (locks.get(id) === current) locks.delete(id);
      release();
    }
  }

  function load(request) {
    const id = request.params.artifactId;
    const artifact = uuid.test(id) && findUpload.get(id, request.user.id);
    if (!artifact || (artifact.status !== 'ready' && artifact.expires_at <= iso())) throw notFound();
    return artifact;
  }

  async function remote(request, artifact, operation, action) {
    try {
      const result = await action();
      console.info(JSON.stringify({ event: 'upload_storage', operation, artifactId: artifact.id,
        requestId: request.id, result: result == null ? 'missing' : result === false ? 'exists' : result.corrupt ? 'invalid' : 'ok' }));
      return result;
    } catch {
      console.info(JSON.stringify({ event: 'upload_storage', operation, artifactId: artifact.id,
        requestId: request.id, result: 'unavailable' }));
      throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Image storage is temporarily unavailable. Try again.');
    }
  }

  const read = (request, artifact) => remote(request, artifact, 'GetObject', () => storage.readImage(artifact.storage_key, pngLimit));
  function verify(object, expected) {
    if (object.corrupt || object.bytes.length !== expected.size || sha256(object.bytes) !== expected.sha256) throw integrity();
  }

  app.addContentTypeParser(['image/png', 'image/jpeg'], { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
  const writeHooks = [origin, authenticated];
  app.post(path, { onRequest: writeHooks, bodyLimit: 8192 }, async (request, reply) => {
    fields(request.body, ['filename', 'mimeType', 'size', 'sha256']);
    const { filename, mimeType, size, sha256: digest } = request.body;
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || !/^[A-Za-z0-9._-]{16,128}$/.test(key)) throw invalid('Provide a valid Idempotency-Key.');
    if (typeof filename !== 'string' || !filename || [...filename].length > 128 || /[\\/\u0000-\u001f\u007f]/.test(filename) ||
        typeof mimeType !== 'string' || !Number.isSafeInteger(size) || size < 1 ||
        typeof digest !== 'string' || digest.length !== 64 || !/^[a-f0-9]{64}$/.test(digest)) throw invalid();
    if (size > rawLimit) throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Upload an image of at most 5 MiB.');
    const expectedMime = /\.png$/i.test(filename) ? 'image/png' : /\.jpe?g$/i.test(filename) ? 'image/jpeg' : null;
    if (mimeType !== expectedMime) throw unsupported();
    const requestHash = sha256(JSON.stringify([path, filename, mimeType, size, digest]));
    const owner = request.user.id;
    const now = Date.now();
    const timestamp = iso(now);
    if (!findKey.get(owner, key, timestamp)) limit(reply, 'upload-reserve', owner, 30, 60_000);
    const result = transaction(db, () => {
      const existing = findKey.get(owner, key, timestamp);
      if (existing) {
        if (existing.request_hash !== requestHash) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'Use a new key for a different upload.');
        return { status: existing.status_code, body: JSON.parse(existing.response_json) };
      }
      const artifactId = randomUUID();
      const expiresAt = iso(now + expiresIn);
      const body = { artifactId, uploadUrl: `${path}/${artifactId}/content`, expiresAt };
      removeExpiredKey.run(owner, key, timestamp);
      insertUpload.run(artifactId, owner, storage.bucket, `uploads/${owner}/${artifactId}/image.png`, mimeType, size, digest, timestamp, expiresAt);
      saveKey.run(owner, key, requestHash, JSON.stringify(body), iso(now + replayFor));
      return { status: 201, body };
    });
    return reply.code(result.status).send(result.body);
  });

  app.put(`${path}/:artifactId/content`, {
    bodyLimit: rawLimit,
    onRequest: [...writeHooks, async (request, reply) => {
      const artifact = load(request);
      if (request.headers['content-type'] !== artifact.original_mime || request.headers['content-encoding']) throw unsupported();
      limit(reply, 'upload-put', request.user.id, 30, 60_000);
    }],
  }, async (request, reply) => {
    const artifact = load(request);
    const bytes = request.body;
    if (!Buffer.isBuffer(bytes) || bytes.length !== artifact.original_size || sha256(bytes) !== artifact.original_sha256) throw mismatch();
    await serial(artifact.id, async () => {
      const row = load(request);
      if (row.status !== 'reserved') return;
      const normalized = await normalizeImage(bytes, row.original_mime);
      load(request);
      const written = await remote(request, row, 'PutObject', () => storage.putImage(row.storage_key, normalized.bytes));
      if (!written) {
        const previous = await read(request, row);
        if (!previous) throw missing();
        verify(previous, normalized);
      }
      stage.run(normalized.size, normalized.sha256, normalized.width, normalized.height, row.id, row.owner_id, iso());
      load(request);
    });
    return reply.code(204).send();
  });

  app.post(`${path}/:artifactId/complete`, { bodyLimit: 8192, onRequest: [...writeHooks, async (request, reply) => {
    load(request);
    limit(reply, 'upload-complete', request.user.id, 60, 60_000);
  }] }, async (request) => {
    emptyBody(request);
    const id = request.params.artifactId;
    return serial(id, async () => {
      const row = load(request);
      if (row.status === 'reserved') throw notReady();
      const object = await read(request, row);
      if (!object) throw missing();
      verify(object, row);
      if (row.status === 'staged') ready.run(row.id, row.owner_id, iso());
      const artifact = load(request);
      return { artifact: { id, mimeType: artifact.mime_type, size: artifact.size, sha256: artifact.sha256,
        width: artifact.width, height: artifact.height, status: 'ready' } };
    });
  });
}
