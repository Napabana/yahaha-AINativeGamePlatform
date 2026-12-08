import { readFileSync } from 'node:fs';
import { invalid, iso } from './http.js';
import { uuid } from './web/scene-contract.js';

const day = 86_400_000;
const client = readFileSync(new URL('./web/admin-observability.js', import.meta.url));
export function registerObservability(app, { db, operatorRead, modelUsage }) {
  const read = { onRequest: operatorRead };
  app.get('/admin-observability.js', read, async (_request, reply) => reply.type('text/javascript; charset=utf-8').send(client));
  app.get('/api/v1/admin/observability', read, async ({ query }) => {
    const { game, version } = query;
    const to = query.to === undefined ? Date.now() + 1 : Date.parse(query.to);
    const from = query.from === undefined ? to - 7 * day : Date.parse(query.from);
    if ([query.from, query.to].some((date) => date !== undefined && !/^\d{4}-\d\d-\d\d$/.test(date)) ||
        !Number.isFinite(from) || !Number.isFinite(to) || from >= to || to - from > 366 * day ||
        [game, version].some((id) => id !== undefined && (typeof id !== 'string' || !uuid.test(id)))) throw invalid();
    const dates = [iso(from), iso(to)];
    const where = (prefix = '') => `${prefix}started_at>=? AND ${prefix}started_at<?
      AND (? IS NULL OR ${prefix}game_id=?) AND (? IS NULL OR ${prefix}version_id=?)`;
    const scope = [...dates, game ?? null, game ?? null, version ?? null, version ?? null];
    const play = db.prepare(`SELECT phase,count(*) AS samples FROM trace_events WHERE ${where()}
      AND role='public-player' AND phase<>'game_start' GROUP BY phase
      UNION ALL SELECT 'game_start',count(*) FROM public_play_starts WHERE ${where()} HAVING count(*)>0
      ORDER BY phase`).all(...scope, ...scope);
    const timings = db.prepare(`SELECT e.phase,count(*) AS samples,round(avg(
        json_extract(e.details,'$.elapsedMs') - json_extract(p.details,'$.elapsedMs')),1) AS meanMs
      FROM trace_events e JOIN trace_events p ON p.id=e.parent_id
      WHERE ${where('e.')} AND e.role='public-player' AND e.phase IN ('load_success','load_failed','game_start','game_end')
        AND p.phase=CASE e.phase WHEN 'game_start' THEN 'load_success' WHEN 'game_end' THEN 'game_start' ELSE 'load_start' END
        AND json_type(e.details,'$.elapsedMs')='integer' AND json_type(p.details,'$.elapsedMs')='integer'
        AND json_extract(e.details,'$.elapsedMs')>=json_extract(p.details,'$.elapsedMs') GROUP BY e.phase`).all(...scope);
    const bundle = db.prepare(`SELECT json_extract(details,'$.visibility') AS visibility,
        coalesce(json_extract(details,'$.cache'),'unknown') AS cache,
        count(*) AS samples,count(json_extract(details,'$.backendMs')) AS timingSamples,
        round(avg(json_extract(details,'$.backendMs')),1) AS meanMs
      FROM trace_events WHERE ${where()} AND phase='bundle_read' GROUP BY visibility,cache`).all(...scope);
    const failures = db.prepare(`SELECT phase,code,count(*) AS samples FROM trace_events WHERE ${where()}
      AND phase IN ('load_failed','runtime_failed','bundle_read','availability_denied') AND status='failed'
      GROUP BY phase,code ORDER BY samples DESC LIMIT 30`).all(...scope);
    const taskScope = (column) => `(? IS NULL AND ? IS NULL OR ${column} IN (SELECT source_task_id FROM game_version_details
      WHERE (? IS NULL OR game_id=?) AND (? IS NULL OR version_id=?)))`;
    const modelArgs = [...dates, game ?? null, version ?? null, ...scope.slice(2)];
    const tasks = db.prepare(`SELECT count(*) AS samples,count(*) FILTER(WHERE status='succeeded') AS succeeded
      FROM generation_tasks WHERE status IN ('succeeded','failed') AND finished_at>=? AND finished_at<? AND ${taskScope('id')}`).get(...modelArgs);
    const generation = { tasks, roleSamples: 0, repairs: 0, requestSamples: 0, timedRoles: 0, meanMs: null,
      requests: 0, tokenSamples: 0, tokens: 0, unpricedRoles: 0, estimates: [], rateSource: 'ADMIN_MODEL_RATES' };
    const estimates = new Map();
    let totalMs = 0;
    for (const row of db.prepare(`SELECT id,attempt,phase,status,code,details FROM trace_events WHERE started_at>=? AND started_at<?
      AND ${taskScope('task_id')} AND role='model' AND status<>'resumed'`).iterate(...modelArgs)) {
      const call = modelUsage(row);
      generation.roleSamples++;
      if (/^code_[1-9]/.test(call.phase)) generation.repairs++;
      if (call.elapsedMs !== null) { generation.timedRoles++; totalMs += call.elapsedMs; }
      if (call.requests !== null) { generation.requestSamples++; generation.requests += call.requests; }
      if (call.tokens.totalTokens !== null) { generation.tokenSamples++; generation.tokens += call.tokens.totalTokens; }
      if (call.estimate === null) { generation.unpricedRoles++; continue; }
      const currency = call.rate.currency;
      const total = estimates.get(currency) ?? { currency, amount: 0, samples: 0 };
      total.amount += call.estimate;
      total.samples++;
      estimates.set(currency, total);
    }
    generation.estimates = [...estimates.values()];
    if (generation.timedRoles) generation.meanMs = Math.round(10 * totalMs / generation.timedRoles) / 10;
    return { from: dates[0], to: dates[1], play, timings, bundle, failures, generation };
  });
}
