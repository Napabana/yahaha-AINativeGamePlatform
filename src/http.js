import { createHash } from 'node:crypto';
import { sendError } from './errors.js';

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    Object.assign(this, { status, code });
  }
}

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const iso = (time = Date.now()) => new Date(time).toISOString();
export const invalid = (message = 'Check the submitted fields.') => new ApiError(400, 'INVALID_INPUT', message);
export const notFound = () => new ApiError(404, 'NOT_FOUND', 'Resource not found.');

export function fields(body, names) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== names.length || !names.every((name) => Object.hasOwn(body, name))) {
    throw invalid();
  }
}

export function emptyBody(request) {
  if (request.body !== undefined || request.headers['transfer-encoding'] ||
      Number(request.headers['content-length'] ?? 0) !== 0) throw invalid('This request must have an empty body.');
}

export function hostGuard(appOrigin) {
  const host = new URL(appOrigin).host;
  return async (request) => {
    if (request.headers.host?.toLowerCase() !== host) throw notFound();
  };
}

export function originGuard(appOrigin) {
  return async (request) => {
    if (request.headers.origin !== appOrigin) throw new ApiError(403, 'BAD_ORIGIN', 'Request origin is not allowed.');
  };
}

export function handleError(error, request, reply) {
  if (error instanceof ApiError) return sendError(request, reply, error.status, error.code, error.message);
  if (error.code === 'ERR_SQLITE_ERROR' && error.errcode === 1811) {
    if (error.message === 'MODERATION_RESTRICTED') return sendError(request,reply,409,'MODERATION_RESTRICTED','This game or version is restricted.');
    if (error.message === 'USER_QUOTA') return sendError(request,reply,429,'USER_QUOTA','The account has reached its configured limit.');
  }
  if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
    return sendError(request, reply, 413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds the size limit.');
  }
  if (error.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
    return sendError(request, reply, 415, 'UNSUPPORTED_MEDIA', 'Unsupported request content type.');
  }
  // Fastify's JSON parser also returns native SyntaxErrors with a 400 status.
  if (error.statusCode === 400) return sendError(request, reply, 400, 'INVALID_INPUT', 'Invalid request body.');
  return sendError(request, reply, 500, 'INTERNAL_ERROR', 'Unexpected service error.');
}

export function transaction(db, action) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function rateLimiter(db) {
  const removeExpired = db.prepare('DELETE FROM request_limits WHERE expires_at <= ?');
  const hit = db.prepare(`INSERT INTO request_limits VALUES (?, ?, 1, ?)
    ON CONFLICT(scope, subject) DO UPDATE SET count = count + 1
    RETURNING count, expires_at`);
  return (reply, scope, subject, maximum, windowMs) => {
    const now = Date.now();
    const row = transaction(db, () => {
      removeExpired.run(now);
      return hit.get(scope, subject, now + windowMs);
    });
    if (row.count > maximum) {
      reply.header('Retry-After', String(Math.max(1, Math.ceil((row.expires_at - now) / 1000))));
      throw new ApiError(429, 'RATE_LIMIT', 'Too many requests. Try again later.');
    }
  };
}
