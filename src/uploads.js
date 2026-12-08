import { randomUUID } from 'node:crypto';
import { ApiError, emptyBody, fields, invalid, iso, notFound, sha256, transaction } from './http.js';
import { normalizeImage, pngLimit, rawLimit } from './images.js';
import { extractVideo, isRules, readRules, referenceMime, rulesLimit, storedLimit, storedMime, videoLimit } from './create-media.js';

const path = '/api/v1/uploads';
const expiresIn = 30 * 60_000;
const replayFor = 24 * 60 * 60_000;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const notReady = () => new ApiError(409, 'UPLOAD_NOT_READY', 'Upload the file first.');
const mismatch = () => new ApiError(409, 'UPLOAD_MISMATCH', 'The bytes do not match the reserved file.');
const unsupported = () => new ApiError(415, 'UNSUPPORTED_MEDIA', 'Use PNG, JPEG, TXT, JSON or MP4 with a matching content type.');
const integrity = () => new ApiError(502, 'ARTIFACT_INTEGRITY', 'Stored upload failed verification.');
const missing = () => new ApiError(502, 'ARTIFACT_UNAVAILABLE', 'Stored upload is missing.');
const types = new Map([['png','image/png'],['jpg','image/jpeg'],['jpeg','image/jpeg'],['txt','text/plain'],['json','application/json'],['mp4','video/mp4']]);
const maximum = (type) => type === 'video/mp4' ? videoLimit : isRules(type) ? rulesLimit : rawLimit;
const tooLarge = () => new ApiError(413, 'PAYLOAD_TOO_LARGE', 'The file exceeds the size limit for its type.');

async function prepare(bytes, mime) {
  if (!referenceMime(mime)) return normalizeImage(bytes, mime);
  let data;
  if (isRules(mime)) {
    try { readRules(bytes, mime); }
    catch { throw new ApiError(422, 'INVALID_RULES', 'Use nonempty UTF-8 text or valid UTF-8 JSON.'); }
    data = bytes;
  } else {
    try { data = await extractVideo(bytes); }
    catch (error) {
      if (error.message === 'INVALID_VIDEO') throw new ApiError(422, 'INVALID_VIDEO', 'Use a readable MP4 up to 10 seconds and 1080p.');
      throw new ApiError(503, 'MEDIA_UNAVAILABLE', 'Video processing is temporarily unavailable. Retry the upload.');
    }
  }
  return { bytes: data, size: data.length, sha256: sha256(data) };
}

export function registerUploads(app, { db, storage, origin, authenticated, limit }) {
  const findUpload = db.prepare('SELECT * FROM artifacts WHERE id = ? AND owner_id = ?');
  const findReference = db.prepare('SELECT * FROM create_references WHERE id = ? AND owner_id = ?');
  const insertUpload = db.prepare(`INSERT INTO artifacts
    (id, owner_id, kind, status, bucket, storage_key, original_mime, original_size, original_sha256, created_at, expires_at)
    VALUES (?, ?, 'upload', 'reserved', ?, ?, ?, ?, ?, ?, ?)`);
  const insertReference = db.prepare(`INSERT INTO create_references
    (id,owner_id,status,storage_key,original_mime,original_size,original_sha256,created_at,expires_at)
    VALUES (?,?,'reserved',?,?,?,?,?,?)`);
  const saveName = db.prepare('INSERT OR IGNORE INTO create_input_filenames (owner_id, artifact_id, filename) VALUES (?,?,?)');
  const stage = db.prepare(`UPDATE artifacts SET status = 'staged', mime_type = 'image/png', size = ?, sha256 = ?, width = ?, height = ?
    WHERE id = ? AND owner_id = ? AND status = 'reserved' AND expires_at > ?`);
  const stageReference = db.prepare(`UPDATE create_references SET status='staged',size=?,sha256=?
    WHERE id=? AND owner_id=? AND status='reserved' AND expires_at>?`);
  const markReady = (table) => db.prepare(`UPDATE ${table} SET status='ready' WHERE id=? AND owner_id=? AND status='staged' AND expires_at>?`);
  const ready = markReady('artifacts');
  const readyReference = markReady('create_references');
  const findKey = db.prepare("SELECT * FROM idempotency_keys WHERE owner_id = ? AND operation = 'reserve-upload' AND key = ? AND expires_at > ?");
  const removeExpiredKey = db.prepare("DELETE FROM idempotency_keys WHERE owner_id = ? AND operation = 'reserve-upload' AND key = ? AND expires_at <= ?");
  const saveKey = db.prepare("INSERT INTO idempotency_keys VALUES (?, 'reserve-upload', ?, ?, ?, 201, ?)");
  const locks = new Map();
  let bodies = 0;
  const accepting = new WeakSet();

  async function serial(id, action) {
    const previous = locks.get(id);
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    locks.set(id, current);
    try { await previous; return await action(); }
    finally { if (locks.get(id) === current) locks.delete(id); release(); }
  }

  function load(request) {
    const id = request.params.artifactId;
    const artifact = uuid.test(id) && (findUpload.get(id, request.user.id) ?? findReference.get(id, request.user.id));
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
      throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Upload storage is temporarily unavailable. Try again.');
    }
  }

  const read = (request, artifact) => remote(request, artifact, 'GetObject', () => referenceMime(artifact.original_mime)
    ? storage.readObject(artifact.storage_key, storedMime(artifact.original_mime), storedLimit(artifact.original_mime))
    : storage.readImage(artifact.storage_key, pngLimit));
  function verify(object, expected) {
    if (!object.bytes || object.corrupt || object.bytes.length !== expected.size || sha256(object.bytes) !== expected.sha256) throw integrity();
  }

  const writeHooks = [origin, authenticated];
  app.post(path, { onRequest: writeHooks, bodyLimit: 8192 }, async (request, reply) => {
    fields(request.body, ['filename', 'mimeType', 'size', 'sha256']);
    const { filename, mimeType, size, sha256: digest } = request.body;
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || !/^[A-Za-z0-9._-]{16,128}$/.test(key)) throw invalid('Provide a valid Idempotency-Key.');
    if (typeof filename !== 'string' || !filename || [...filename].length > 128 || /[\\/\u0000-\u001f\u007f]/.test(filename) ||
        typeof mimeType !== 'string' || !Number.isSafeInteger(size) || size < 1 ||
        typeof digest !== 'string' || digest.length !== 64 || !/^[a-f0-9]{64}$/.test(digest)) throw invalid();
    const extension = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
    if (mimeType !== types.get(extension)) throw unsupported();
    if (size > maximum(mimeType)) throw tooLarge();
    const requestHash = sha256(JSON.stringify([path, filename, mimeType, size, digest]));
    const owner = request.user.id;
    const now = Date.now();
    const timestamp = iso(now);
    if (!findKey.get(owner, key, timestamp)) limit(reply, 'upload-reserve', owner, 30, 60_000);
    const result = transaction(db, () => {
      const existing = findKey.get(owner, key, timestamp);
      if (existing) {
        if (existing.request_hash !== requestHash) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'Use a new key for a different upload.');
        const body = JSON.parse(existing.response_json);
        saveName.run(owner, body.artifactId, filename);
        return { status: existing.status_code, body };
      }
      const artifactId = randomUUID();
      const expiresAt = iso(now + expiresIn);
      const body = { artifactId, uploadUrl: `${path}/${artifactId}/content`, expiresAt };
      removeExpiredKey.run(owner, key, timestamp);
      if (referenceMime(mimeType)) {
        insertReference.run(artifactId, owner, `uploads/${owner}/${artifactId}/reference`, mimeType, size, digest, timestamp, expiresAt);
      } else {
        insertUpload.run(artifactId, owner, storage.bucket, `uploads/${owner}/${artifactId}/image.png`, mimeType, size, digest, timestamp, expiresAt);
      }
      saveName.run(owner, artifactId, filename);
      saveKey.run(owner, key, requestHash, JSON.stringify(body), iso(now + replayFor));
      return { status: 201, body };
    });
    return reply.code(result.status).send(result.body);
  });

  app.register(async (raw) => {
    raw.removeContentTypeParser(['application/json', 'text/plain']);
    raw.addContentTypeParser([...new Set(types.values())], { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
    raw.put(`${path}/:artifactId/content`, {
      bodyLimit: videoLimit,
      onRequest: [...writeHooks, async (request, reply) => {
        const artifact = load(request);
        if (request.headers['content-type'] !== artifact.original_mime || request.headers['content-encoding']) throw unsupported();
        const length = Number(request.headers['content-length']);
        if (length > maximum(artifact.original_mime)) throw tooLarge();
        if (request.headers['transfer-encoding'] || length !== artifact.original_size) throw mismatch();
        limit(reply, 'upload-put', request.user.id, 30, 60_000);
        if (artifact.original_mime === 'video/mp4') limit(reply, 'upload-video', request.user.id, 6, 60_000);
        if (bodies >= 8) {
          reply.header('Retry-After', '5');
          throw new ApiError(429, 'RATE_LIMIT', 'Uploads are busy. Try again shortly.');
        }
        accepting.add(request);
        bodies++;
        reply.raw.once('close', () => { if (accepting.delete(request)) bodies--; });
      }],
      onResponse: async (request) => { if (accepting.delete(request)) bodies--; },
    }, async (request, reply) => {
      const artifact = load(request);
      const bytes = request.body;
      if (!Buffer.isBuffer(bytes) || bytes.length !== artifact.original_size || sha256(bytes) !== artifact.original_sha256) throw mismatch();
      await serial(artifact.id, async () => {
        const row = load(request);
        if (row.status !== 'reserved') return;
        const mime = row.original_mime;
        const reference = referenceMime(mime);
        const normalized = await prepare(bytes, mime);
        load(request);
        const written = await remote(request, row, 'PutObject', () => reference
          ? storage.putObject(row.storage_key, storedMime(mime), normalized.bytes) : storage.putImage(row.storage_key, normalized.bytes));
        if (!written) {
          const previous = await read(request, row);
          if (!previous) throw missing();
          verify(previous, normalized);
        }
        const fields = [row.id, row.owner_id, iso()];
        if (reference) stageReference.run(normalized.size, normalized.sha256, ...fields);
        else stage.run(normalized.size, normalized.sha256, normalized.width, normalized.height, ...fields);
        load(request);
      });
      return reply.code(204).send();
    });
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
      const reference = referenceMime(row.original_mime);
      if (row.status === 'staged') (reference ? readyReference : ready).run(row.id, row.owner_id, iso());
      const artifact = load(request);
      return { artifact: { id, mimeType: reference ? artifact.original_mime : artifact.mime_type, size: artifact.size, sha256: artifact.sha256,
        width: artifact.width ?? null, height: artifact.height ?? null, status: 'ready' } };
    });
  });
}
