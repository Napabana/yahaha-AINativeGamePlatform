import { invalid, notFound, sha256 } from './http.js';
import { candidateValid, keys, shaPattern } from './web/v2-contract.js';
import { uuid } from './web/scene-contract.js';

const root = '/api/v1/admin/tasks/:taskId';
const framePath = /^evidence\/[0-9]-(?:start|progress|end|idle)\.png$/;
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const numericId = (value) => typeof value === 'string' && /^[1-9]\d{0,14}$/.test(value);
const count = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max ? n : null;
const outcome = (v) => ['playing','win','lose'].includes(v) ? v : null;
const errorCode = (v, key) => typeof v === 'string' && /^[A-Z][A-Z_0-9]{0,63}$/.test(v) && !(key && v.includes(key)) ? v : null;
const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
const locks = (reply) => reply.header('Content-Security-Policy', "default-src 'none'; sandbox; frame-ancestors 'none'")
  .header('Cross-Origin-Resource-Policy', 'same-origin').header('Cache-Control', 'no-store');
const hash = (value) => typeof value === 'string' && shaPattern.test(value) ? value : null;

function safeText(value, key) {
  if (typeof value !== 'string') return null;
  if (key && value.includes(key)) return '[redacted]';
  return value.replace(/[^\r\n]*(?:bearer\s+|(?:api[_ -]?key|access[_ -]?token|secret|password|authorization|cookie|credential|private key)\s*['"`]?\s*[:=]|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|sk-(?:proj-|svcacct-)?|AKIA)[\w-]{12,}|[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}|:\/\/[^\s/]+:[^\s/]+@)[^\r\n]*/gi, '[redacted]')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '�');
}

function screenedSource(source, key) {
  if (key && source.includes(key) || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(source)) return null;
  return source.split('\n').map((line) => safeText(line, key));
}

function textChange(before, after, key) {
  const left = before == null ? [] : screenedSource(before, key);
  const right = after == null ? [] : screenedSource(after, key);
  if (!left || !right) return { withheld: true, before: null, after: null };
  const originalLeft = before?.split('\n') ?? [];
  const originalRight = after?.split('\n') ?? [];
  let start = 0, end = 0;
  while (start < left.length && start < right.length && originalLeft[start] === originalRight[start]) start++;
  while (end < left.length - start && end < right.length - start && originalLeft.at(-end - 1) === originalRight.at(-end - 1)) end++;
  function excerpt(lines) {
    const changed = lines.length - start - end;
    const offset = Math.max(0, start - 2);
    const stop = Math.min(lines.length, start + changed + 2, offset + 18);
    let clipped = false;
    const selected = lines.slice(offset, stop).map((line, index) => {
      clipped ||= line.length > 220;
      return { line: offset + index + 1, changed: offset + index >= start && offset + index < start + changed,
        text: line.length > 220 ? `${line.slice(0, 220)}…` : line };
    });
    return { lines: selected, changedLines: changed, truncated: clipped || stop < start + changed };
  }
  return { before: before == null ? null : excerpt(left), after: after == null ? null : excerpt(right) };
}

function verifiedPayload(row) {
  if (!row || Buffer.byteLength(row.payload) > 56 * 1024 * 1024 || sha256(row.payload) !== row.output_sha) return null;
  return parse(row.payload);
}

function replayRows(report) {
  if (!Array.isArray(report?.replay)) return null;
  return report.replay.slice(0, 10).map((item) => ({ outcome: outcome(item?.outcome), inputs: count(item?.inputs, 10),
    ...Object.fromEntries(['start','progress','end','without'].filter((field) => hash(item?.[field])).map((field) => [field, item[field]])),
    effects: Array.isArray(item?.effects) ? item.effects.slice(0, 10)
      .filter((pair) => Array.isArray(pair) && pair.length === 2 && pair.every(hash)) : [],
  }));
}

function recordedFrames(value) {
  const frames = new Map();
  const raw = value?.privateFrames ?? value?.data?.images;
  if (!Array.isArray(raw)) return frames;
  for (const item of raw.slice(0, 40)) {
    if (!Array.isArray(item) || typeof item[0] !== 'string' || !framePath.test(item[0]) || typeof item[1] !== 'string' ||
        item[1].length > 1_400_000 || frames.has(item[0])) continue;
    const bytes = Buffer.from(item[1], 'base64');
    if (bytes.length < 33 || !bytes.subarray(0, 8).equals(png) || bytes.toString('base64') !== item[1] ||
        bytes.toString('ascii',12,16) !== 'IHDR' || bytes.readUInt32BE(16) !== 640 || bytes.readUInt32BE(20) !== 360) continue;
    frames.set(item[0], bytes);
  }
  return frames;
}

function approvedScenarios(plan, key) {
  if (!Array.isArray(plan?.data?.cases)) return null;
  return plan.data.cases.slice(0, 10).map((item) => ({
    name: safeText(item?.name, key)?.slice(0, 60) ?? null,
    seed: count(item?.seed, 0x7fffffff), expected: outcome(item?.expect),
    checks: Array.isArray(item?.checks) ? item.checks.slice(0,18).map((index) => count(index,17)) : null,
    steps: Array.isArray(item?.steps) ? item.steps.slice(0, 10).map((step) => ({
      mode: ['wait','keyboard','touch'].includes(step?.mode) ? step.mode : null,
      key: keys.includes(step?.key) ? step.key : null, ticks: count(step?.ticks, 3600),
    })) : null,
  }));
}

export function registerQaComparison(app, { db, model, getOperatorRead }) {
  // The existing operations registrar supplies the same authorization used by its legacy routes.
  const read = { onRequest: async (request, reply) => {
    for (const guard of getOperatorRead()) {
      await guard(request, reply);
      if (reply.sent) return reply;
    }
  } };
  const task = db.prepare('SELECT id FROM generation_tasks WHERE id=?');
  const events = db.prepare(`SELECT id,attempt,phase,role,status,code,parent_id,details FROM trace_events WHERE task_id=?
    AND (role='worker' AND phase='worker' OR role='model' AND phase IN ('code_0','code_1','code_2')
      OR role='browser-qa' AND phase IN ('qa_0','qa_1','qa_2')) AND attempt>0 ORDER BY attempt,id`);
  const checkpoint = db.prepare(`SELECT c.payload,c.output_sha FROM generation_checkpoints c JOIN trace_events e ON e.id=c.event_id
    WHERE c.task_id=? AND c.stage=? AND c.event_id=? AND c.output_sha=e.output_sha AND c.input_sha=e.input_sha AND c.attempt=e.attempt
    AND e.task_id=c.task_id AND e.phase=c.stage AND e.status IN ('failed','succeeded')`);
  const retry = db.prepare(`SELECT r.payload,r.output_sha FROM qa_retry_evidence r JOIN trace_events e ON e.id=r.event_id
    WHERE e.id=? AND e.output_sha=r.output_sha AND e.status='failed'`);
  const planRow = db.prepare(`SELECT event_id FROM generation_checkpoints WHERE task_id=? AND stage='plan' AND attempt<=?`);
  const secret = () => { try { return model?.getKey?.() || null; } catch { return null; } };
  function choices(taskId) {
    if (!uuid.test(taskId) || !task.get(taskId)) throw notFound();
    const rows = events.all(taskId);
    const index = new Map(rows.map((event) => [event.id, event]));
    const workers = new Map();
    const stages = new Map();
    for (const event of rows) {
      if (event.phase === 'worker') { workers.set(event.attempt, event); continue; }
      const round = Number(event.phase.at(-1));
      const slotKey = `${event.attempt}:${round}`;
      const slot = stages.get(slotKey) ?? { round, code: null, qa: null };
      if (event.role === 'model') slot.code = event;
      else {
        slot.qa = event;
        const qaOrigin = event.status === 'resumed' ? index.get(event.parent_id) : event;
        const parent = index.get(qaOrigin?.parent_id);
        // For a reused QA result, use its original candidate if no code event was recorded on this attempt.
        if (parent?.phase === `code_${round}` && parent.attempt <= event.attempt) slot.code ??= parent;
      }
      stages.set(slotKey, slot);
    }
    const items = [...stages.values()].map((slot) => ({ ...slot, event: slot.qa ?? slot.code }));
    for (const item of items) workers.delete(item.event.attempt);
    for (const event of workers.values()) items.push({ event, round: null, code: null, qa: null });
    return items.sort((a,b) => a.event.attempt - b.event.attempt || a.event.id - b.event.id);
  }
  function describe({ event, round, code, qa }, key) {
    return { id: event.id, attempt: event.attempt, round, status: event.status, error: errorCode(event.code, key),
      codeEvent: code?.id ?? null, qaEvent: qa?.id ?? null };
  }
  function evidence(taskId, row) {
    if (!row) return null;
    return verifiedPayload(checkpoint.get(taskId, row.phase, row.status === 'resumed' ? row.parent_id : row.id)) ?? verifiedPayload(retry.get(row.id));
  }
  function load(taskId, item, key) {
    const code = evidence(taskId, item.code);
    const qa = evidence(taskId, item.qa);
    const details = qa?.evidence ?? parse(item.qa?.details);
    const played = replayRows(qa?.evidence?.report ?? qa?.data?.report ?? details?.report);
    const frames = recordedFrames(qa);
    const planEvent = planRow.get(taskId, item.event.attempt)?.event_id;
    const plans = planEvent ? approvedScenarios(verifiedPayload(checkpoint.get(taskId, 'plan', planEvent)), key) : null;
    const index = count(details?.scenario, 9);
    const failure = item.qa && (item.qa.status === 'failed' || qa?.issue) ? {
      index, instruction: count(details?.instruction, 9), outcome: outcome(details?.observed),
      stage: ['launch','handshake','ready','step','input_down','input_up','capture','queue'].includes(details?.stage) ? details.stage : null,
      error: errorCode(qa?.issue ?? item.qa.code, key),
    } : null;
    const scenarios = item.qa ? Array.from({ length: Math.max(plans?.length ?? 0, played?.length ?? 0, (index ?? -1) + 1) }, (_, i) => ({
      plan: plans?.[i] ?? null, recorded: played?.[i] ?? null, failure: i === index ? failure : null,
    })) : [];
    const modules = candidateValid(code?.data) ? new Map(code.data.modules.map(({ path, code }) => [path, code])) : null;
    const missing = [];
    if (!modules) missing.push('modules');
    if (!item.qa) missing.push('qa');
    if (!plans || !item.qa) missing.push('scenarioDefinitions');
    if (!played) missing.push('replayReport');
    if (!frames.size) missing.push('screenshots');
    return { modules, scenarios, frames, summary: { ...describe(item, key), failure, missing } };
  }
  const metadata = (value) => value == null ? null : { bytes: Buffer.byteLength(value), sha256: sha256(value) };
  function compareModules(left, right, key) {
    const paths = [...new Set([...(left?.keys() ?? []), ...(right?.keys() ?? [])])].sort();
    return paths.map((path) => {
      const before = left?.get(path), after = right?.get(path);
      const change = !left || !right ? 'unknown' : before === undefined ? 'added' : after === undefined ? 'removed' : before !== after ? 'changed' : 'unchanged';
      return { path, change, before: metadata(before), after: metadata(after),
        text: ['added','removed','changed'].includes(change) ? textChange(before, after, key) : null };
    });
  }
  const select = (items, id) => {
    if (!numericId(id)) throw invalid('Choose evidence from this task.');
    const item = items.find(({ event }) => event.id === Number(id));
    if (!item) throw notFound();
    return item;
  };
  app.get(`${root}/comparison`, read, async ({ params: { taskId }, query }, reply) => {
    locks(reply);
    const items = choices(taskId);
    const { before, after, ...extra } = query;
    if (Object.keys(extra).length || before !== undefined && before === after) throw invalid();
    const key = secret();
    if (before === undefined && after === undefined) return { choices: items.map((item) => describe(item, key)) };
    const a = load(taskId, select(items, before), key);
    const b = load(taskId, select(items, after), key);
    const frameIndex = (side) => new Map([...side.frames].map(([path, bytes]) => [path, { bytes: bytes.length, sha256: sha256(bytes),
      url: `/api/v1/admin/tasks/${taskId}/comparison/${side.summary.id}/screenshot/${encodeURIComponent(path)}` }]));
    const leftFrames = frameIndex(a), rightFrames = frameIndex(b);
    return { before: a.summary, after: b.summary, modules: compareModules(a.modules, b.modules, key),
      scenarios: Array.from({ length: Math.max(a.scenarios.length, b.scenarios.length) }, (_, index) => {
        const before = a.scenarios[index] ?? null, after = b.scenarios[index] ?? null;
        return { index, changed: !before || !after ? null : JSON.stringify(before) !== JSON.stringify(after), before, after };
      }),
      screenshots: [...new Set([...leftFrames.keys(), ...rightFrames.keys()])].sort().map((path) => {
        const before = leftFrames.get(path) ?? null, after = rightFrames.get(path) ?? null;
        return { path, changed: before && after ? before.sha256 !== after.sha256 : null, before, after };
      }) };
  });
  app.get(`${root}/comparison/:eventId/screenshot/:path`, read, async ({ params }, reply) => {
    if (!framePath.test(params.path)) throw notFound();
    const item = select(choices(params.taskId), params.eventId);
    const bytes = recordedFrames(evidence(params.taskId, item.qa)).get(params.path);
    if (!bytes) throw notFound();
    return locks(reply).type('image/png').send(bytes);
  });
  app.addHook('preSerialization', async (request, reply, value) => {
    if (request.routeOptions.url !== `${root}/candidates/:stage` || reply.statusCode !== 200 || !value) return value;
    locks(reply);
    const key = secret();
    const modules = Array.isArray(value.modules) ? value.modules : null;
    const report = value.report && { digest: hash(value.report.digest), replay: replayRows(value.report) };
    return { issue: errorCode(value.issue, key), ...(modules && { modules: candidateValid({ modules }) ? modules.map(({ path, code }) =>
      ({ path, code: screenedSource(code, key)?.join('\n') ?? '[redacted]' })) : [] }),
      ...(report && { report }), ...(Array.isArray(value.frames) && { frames: [...recordedFrames({ privateFrames: value.frames })]
        .map(([path, bytes]) => [path, bytes.toString('base64')]) }) };
  });
}
