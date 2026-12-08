import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { registerAuth } from './auth.js';
import { sendError } from './errors.js';
import { handleError, hostGuard, originGuard, rateLimiter } from './http.js';
import { registerUploads } from './uploads.js';
import { registerWeb } from './web.js';

export function createApp({ db, storage, appOrigin, runtimeOrigin, checkDatabase, model, closeDependencies = () => {} }) {
  const app = Fastify({ logger: false, requestIdHeader: false, genReqId: () => randomUUID(), requestTimeout: 30_000 });
  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Request-Id', request.id);
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
  });
  app.addHook('onClose', async () => closeDependencies());
  app.setNotFoundHandler((request, reply) => sendError(request, reply, 404, 'NOT_FOUND', 'Resource not found.'));
  app.setErrorHandler(handleError);

  app.get('/health/live', async () => ({ status: 'ok' }));
  async function checkReady(request, reply) {
    try {
      checkDatabase();
      await storage.check();
      return true;
    } catch {
      sendError(request, reply, 503, 'SERVICE_NOT_READY', 'Service dependencies are unavailable.');
      return false;
    }
  }
  app.get('/health/ready', async (request, reply) => {
    if (await checkReady(request, reply)) return { status: 'ok' };
    return reply;
  });
  app.get('/health/generation', async (request, reply) => {
    if (!(await checkReady(request, reply))) return reply;
    if (await hasPinnedModel(model)) return { status: 'ok' };
    return sendError(request, reply, 503, 'MODEL_UNAVAILABLE', 'The configured model is unavailable.');
  });
  app.register(async (business) => {
    business.addHook('onRequest', hostGuard(appOrigin));
    const origin = originGuard(appOrigin);
    const limit = rateLimiter(db);
    const { authenticated, currentUser } = registerAuth(business, { db, appOrigin, origin, limit });
    registerUploads(business, { db, storage, origin, authenticated, limit });
    registerWeb(business, { runtimeOrigin, currentUser });
  });
  return app;
}

async function hasPinnedModel({ endpoint, tag, digest }) {
  if (!digest) return false;
  try {
    const response = await fetch(`${endpoint}/api/tags`, { signal: AbortSignal.timeout(2500), redirect: 'error' });
    if (!response.ok) {
      await response.body?.cancel();
      return false;
    }
    const { models } = await response.json();
    return Array.isArray(models) && models.some((model) =>
      model.name === tag && model.digest?.replace(/^sha256:/, '') === digest);
  } catch {
    return false;
  }
}
