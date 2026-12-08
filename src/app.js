import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import { registerAdminArtifacts } from './admin-artifacts.js';
import { registerAdminConsole } from './admin-console.js';
import { registerAdminTokenBudget } from './admin-token-budget.js';
import { registerAdminTrace, sanitizeEvent } from './admin-trace.js';
import { registerAuth } from './auth.js';
import { bundles } from './bundles.js';
import { registerCatalog } from './catalog.js';
import { registerCreate } from './create-api.js';
import { sendError } from './errors.js';
import { createV2Worker } from './v2-generation.js';
import { handleError, hostGuard, originGuard, rateLimiter } from './http.js';
import { registerMaintenanceGuards } from './maintenance-guards.js';
import { modelConfigured } from './model.js';
import { registerOperations } from './operations.js';
import { registerPlayerDetails } from './player-details.js';
import { registerOperatorAccounts } from './operator-accounts.js';
import { registerPlayTrace } from './play-trace.js';
import { registerQaComparison } from './qa-comparison.js';
import { stagingStorage } from './staging.js';
import { registerUploads } from './uploads.js';
import { registerWeb } from './web.js';

export function createApp({ db, storage, appOrigin, runtimeOrigin, checkDatabase, model,
  manifestKey, manifestKeyId, oauthFixtures, startGenerationWorker = true, closeDependencies = () => {} }) {
  const app = Fastify({ logger: false, requestIdHeader: false, genReqId: () => randomUUID(), requestTimeout: 30_000 });
  let worker;
  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Request-Id', request.id);
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
  });
  app.addHook('onClose', async () => {
    try { await worker?.close(); } finally { await closeDependencies(); }
  });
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
    if (modelConfigured(model)) return { status: 'ok' };
    return sendError(request, reply, 503, 'MODEL_UNAVAILABLE', 'Company game generation is not configured.');
  });
  app.register(async (business) => {
    business.addHook('onRequest', hostGuard(appOrigin));
    const origin = originGuard(appOrigin);
    const limit = rateLimiter(db);
    const { authenticated, currentUser } = registerAuth(business, { db, appOrigin, origin, limit, fixtures: oauthFixtures });
    business.decorateRequest('bundleTraceError', null);
    business.decorateRequest('bundleTraceDigest', null);
    registerMaintenanceGuards(business, db);
    business.addHook('preSerialization', async (request, _reply, payload) => {
      if (request.routeOptions.url !== '/api/v1/admin/trace' || !Array.isArray(payload?.events)) return payload;
      return { ...payload, events: payload.events.map(sanitizeEvent) };
    });
    registerUploads(business, { db, storage, origin, authenticated, limit });
    // Install the legacy candidate response guard before the candidate route is registered.
    registerQaComparison(business, { db, model, getOperatorRead: () => operatorRead });
    const { operatorRead } = registerOperations(business, { db, authenticated, origin });
    const bundle = manifestKey ? bundles({ db, storage: stagingStorage(storage, db), manifestKey, manifestKeyId }) : null;
    registerAdminConsole(business, { db, bundle, operatorRead, origin });
    registerOperatorAccounts(business, { db, origin, operatorRead, limit });
    registerAdminTokenBudget(business, { db, origin, operatorRead });
    registerAdminArtifacts(business, { db, bundle, operatorRead });
    registerAdminTrace(business, { db, operatorRead });
    const adminEvidenceClient = readFileSync(new URL('./web/admin-evidence.js', import.meta.url));
    business.get('/admin-evidence.js', { onRequest: operatorRead }, async (_request, reply) =>
      reply.type('text/javascript; charset=utf-8').send(adminEvidenceClient));
    let catalog;
    if (bundle) {
      registerPlayTrace(business, { db, origin, limit, currentUser });
      registerCreate(business, { db, bundle, storage, model, origin, authenticated, checkReady, manifestKey });
      catalog = registerCatalog(business, { db, currentUser, authenticated, origin, limit });
      registerPlayerDetails(business, { db, bundle });
      if (startGenerationWorker) worker = createV2Worker({ db, model, bundle, readReference: (...args) => storage.readObject(...args) });
    }
    registerWeb(business, { db, runtimeOrigin, currentUser, operatorRead, catalog });
  });
  return app;
}
