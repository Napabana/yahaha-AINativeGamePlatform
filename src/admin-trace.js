import { invalid, notFound } from './http.js';
import { registerObservability } from './admin-observability.js';
import { bundlePath } from './bundles.js';
import { usageBits } from './pi-role-stream.js';
import { uuid } from './web/scene-contract.js';

const base = '/api/v1/admin';
const scopes = { task: 'task_id', game: 'game_id', version: 'version_id', session: 'session_id', request: 'request_id', operator: 'actor_id' };
const sha = /^[a-f0-9]{64}$/;
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
const safeCode = (value) => typeof value === 'string' && /^[A-Z][A-Z_0-9]{0,63}$/.test(value) ? value : null;
const feeFields = ['input','output','cacheRead','cacheWrite'];
function rates() {
  try {
    const configured = JSON.parse(process.env.ADMIN_MODEL_RATES ?? '{}');
    return Object.fromEntries(Object.entries(configured).filter(([name, rate]) => name.length <= 128 && rate &&
      /^[A-Z]{3}$/.test(rate.currency) && feeFields.every((key) => typeof rate[key] === 'number' && rate[key] >= 0 && rate[key] <= 100_000)));
  } catch { return {}; }
}
const parsed = (details) => { try { return typeof details === 'string' ? JSON.parse(details) : details; } catch { return null; } };

export function sanitizeEvent(row) {
  const data = parsed(row.details);
  const details = {};
  for (const key of ['elapsedMs','backendMs','maxTokens','timeoutMs','auditId','eventId','caseId','scenario','instruction','httpStatus','previousRevision']) {
    const value = count(data?.[key]);
    if (value !== null) details[key] = value;
  }
  if (data?.retry === true) details.retry = true;
  for (const key of ['gameId','versionId','previousVersionId','assetId']) if (typeof data?.[key] === 'string' && uuid.test(data[key])) details[key] = data[key];
  for (const key of ['digest','pack']) if (typeof data?.[key] === 'string' && sha.test(data[key])) details[key] = data[key];
  for (const [key, allowed] of Object.entries({ visibility:['public','preview'], outcome:['win','lose'], decision:['approved','rejected'],
    cache:['full','revalidated','bypass','unknown'], stage:['public','publication','queue','launch','handshake','ready','step','input_down','input_up','capture'], reason:['SERVICE_RESTORED','RETRY_UNCERTAIN'] })) {
    if (allowed.includes(data?.[key])) details[key] = data[key];
  }
  if (safeCode(data?.roleCode)) details.roleCode = data.roleCode;
  if (typeof data?.path === 'string' && bundlePath(data.path,true)) details.path = data.path;
  if (Array.isArray(data?.objects)) details.objects = data.objects.slice(0,100).filter((item) => item && typeof item.path === 'string' && bundlePath(item.path,true)).map((item) => ({
    path:item.path, size:count(item.size), sha256:typeof item.sha256 === 'string' && sha.test(item.sha256) ? item.sha256 : null,
  }));
  const { id,parent_id,task_id,game_id,version_id,attempt,phase,role,tool,status,code,request_id,session_id,actor_id,input_sha,output_sha,started_at,finished_at } = row;
  return { id,parent_id,task_id,game_id,version_id,attempt,phase,role,tool,status,code:safeCode(code),request_id,session_id,actor_id,input_sha,output_sha,
    started_at,finished_at,details:Object.keys(details).length ? details : null };
}

function usage(row, configured) {
  const data = parsed(row.details);
  const metrics = data?.metrics;
  const known = count(metrics?.usageKnown);
  const tokens = Object.fromEntries(Object.entries(usageBits).map(([key, bit]) => [key,
    (known === null ? metrics?.usageSamples > 0 : Boolean(known & bit)) ? count(metrics.usage?.[key]) : null]));
  if (known === null && metrics?.usageSamples > 0) {
    // Historical gateway receipts can contain initialized zeros for omitted fields.
    for (const key of ['input','output','cacheRead','totalTokens']) if (tokens[key] === 0) tokens[key] = null;
    if (tokens.input !== null && tokens.output !== null && tokens.totalTokens !== tokens.input + tokens.output) tokens.input = null;
  }
  const model = typeof data?.model === 'string' && /^[a-zA-Z0-9._:/-]{1,128}$/.test(data.model) ? data.model : null;
  const rate = model && Object.hasOwn(configured, model) ? configured[model] : null;
  const billable = { ...tokens, input: tokens.input === null || tokens.cacheRead === null || tokens.cacheRead > tokens.input ? null : tokens.input - tokens.cacheRead };
  const estimate = metrics?.requests === 0 ? 0 : rate && feeFields.every((key) => billable[key] !== null) ?
    feeFields.reduce((sum,key) => sum + rate[key]*billable[key]/1_000_000,0) : null;
  return { eventId:row.id,attempt:row.attempt,phase:row.phase,status:row.status,code:safeCode(codeOf(data, row)),model,tokens,
    requests:count(metrics?.requests),elapsedMs:count(data?.elapsedMs),rate:rate ? { currency:rate.currency, perMillion:Object.fromEntries(feeFields.map((key) => [key,rate[key]])) } : null,
    estimate: rate ? estimate : null };
}
const codeOf = (details, row) => details?.roleCode ?? row.code;

export function registerAdminTrace(app, { db, operatorRead }) {
  const config = rates();
  const modelUsage = (row) => usage(row,config);
  registerObservability(app, { db, operatorRead, modelUsage });
  const read = { onRequest: operatorRead };
  function scope({kind,id}) {
    if (!Object.hasOwn(scopes,kind) || typeof id !== 'string' || !uuid.test(id)) throw invalid('Enter a valid trace identifier.');
    if (kind === 'game') return { matching:`(game_id=? OR task_id IN (SELECT source_task_id FROM game_version_details WHERE game_id=?)
      OR task_id IN (SELECT task_id FROM game_derivations WHERE source_game_id=?))`, values:[id,id,id] };
    if (kind === 'version') return { matching:`(version_id=? OR (version_id IS NULL AND task_id=(SELECT source_task_id FROM game_version_details WHERE version_id=?)))`,values:[id,id] };
    return { matching:`${scopes[kind]}=?`,values:[id] };
  }
  function filter(query) {
    const { matching, values } = scope(query);
    const clauses = [matching];
    if (query.code) {
      if (!safeCode(query.code)) throw invalid();
      clauses.push('code=?'); values.push(query.code);
    }
    if (query.attempt !== undefined) {
      if (!/^\d{1,4}$/.test(query.attempt)) throw invalid();
      clauses.push('attempt=?'); values.push(Number(query.attempt));
    }
    return { where:clauses.join(' AND '),values };
  }
  function eventId(value, fallback) {
    if (value === undefined) return fallback;
    if (!/^\d{1,15}$/.test(value)) throw invalid();
    return Number(value);
  }
  app.get(`${base}/events`, read, async ({ query }) => {
    const {where,values} = filter(query);
    const rows = db.prepare(`SELECT * FROM trace_events WHERE ${where} AND id<? ORDER BY id DESC LIMIT 101`)
      .all(...values,eventId(query.before,Number.MAX_SAFE_INTEGER));
    const page = rows.slice(0,100);
    return { events:page.reverse().map(sanitizeEvent),nextBefore:rows.length>100 ? page[0].id : null };
  });
  app.get(`${base}/events/:eventId`, read, async ({ query,params }) => {
    const {where,values} = filter(query);
    const row = db.prepare(`SELECT * FROM trace_events WHERE ${where} AND id=?`).get(...values,eventId(params.eventId));
    if (!row) throw notFound();
    return sanitizeEvent(row);
  });
  app.get(`${base}/events/stream`, read, async ({ query,headers }, reply) => {
    const {where,values} = filter(query);
    const after = eventId(headers['last-event-id'] ?? query.after,0);
    const rows = db.prepare(`SELECT * FROM trace_events WHERE ${where} AND id>? ORDER BY id LIMIT 100`).all(...values,after);
    return reply.type('text/event-stream; charset=utf-8').header('X-Accel-Buffering','no').send(
      `retry: ${rows.length === 100 ? 500 : 2500}\n\n` + rows.map((row) => `id: ${row.id}\nevent: trace\ndata: ${JSON.stringify(sanitizeEvent(row))}\n\n`).join(''));
  });
  app.get(`${base}/tasks/:taskId/usage`, read, async ({ params }) => {
    const task = db.prepare('SELECT v2_run,attempt FROM generation_tasks WHERE id=?').get(params.taskId);
    if (!task) throw notFound();
    const calls = db.prepare("SELECT id,attempt,phase,status,code,details FROM trace_events WHERE task_id=? AND role='model' AND status<>'resumed' ORDER BY id")
      .all(params.taskId).map(modelUsage);
    const attempts = Array.from({ length:task.v2_run ?? task.attempt }, (_, index) => {
      const attempt = index + 1;
      const rows = calls.filter((row) => row.attempt === attempt);
      const currencies = new Set(rows.map((row) => row.rate?.currency));
      return { attempt,calls:rows,repairs:rows.filter((row) => /^code_[1-9]/.test(row.phase)).length,
        totalTokens:rows.length && rows.every((row) => row.tokens.totalTokens !== null) ? rows.reduce((n,row) => n+row.tokens.totalTokens,0) : null,
        estimate:rows.length && currencies.size === 1 && rows.every((row) => row.estimate !== null) ? rows.reduce((n,row) => n+row.estimate,0) : null,
        currency:currencies.size === 1 ? rows[0].rate?.currency ?? null : null };
    });
    return { attempts,rateSource:'ADMIN_MODEL_RATES' };
  });
  app.get('/api/v1/tasks/:taskId/events', { onRequest: operatorRead.slice(0,1) }, async ({ params, user, query, headers }, reply) => {
    if (!db.prepare('SELECT 1 FROM generation_tasks WHERE id=? AND owner_id=?').get(params.taskId,user.id)) throw notFound();
    const after = eventId(headers['last-event-id'] ?? query.after,0);
    const rows = db.prepare(`SELECT id,parent_id,attempt,phase,role,tool,status,code,started_at,finished_at FROM trace_events WHERE task_id=? AND id>?
      AND session_id IS NULL AND role IN ('worker','model','pi','orchestrator','browser-qa','database','object-storage','operator','owner')
      AND phase<>'bundle_read' ORDER BY id LIMIT 100`).all(params.taskId,after);
    return reply.type('text/event-stream; charset=utf-8').header('X-Accel-Buffering','no').send(
      'retry: 2500\n\n' + rows.map((row) => `id: ${row.id}\nevent: trace\ndata: ${JSON.stringify(row)}\n\n`).join(''));
  });
}
