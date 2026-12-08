import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { chmod, readFile, rm } from 'node:fs/promises';
import { qaBudget, queuePath, receive, replyLimit, requestLimit } from './v2-queue.js';
import { replayCases, ReplayError, sandboxStatus } from './v2-browser.js';
import { candidateValid, entryV2, exact, modulePath, planPath, planValid, shaPattern, sourceLimits, v2Limits } from './web/v2-contract.js';

const assetPath = /^assets\/[a-f0-9-]{36}\.png$/;
const trustedEntry = await readFile(new URL('./web/runtime-entry.js', import.meta.url));
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const decode = (text, limit) => {
  if (typeof text !== 'string' || text.length > Math.ceil(limit / 3) * 4) throw new Error();
  const bytes = Buffer.from(text, 'base64');
  if (!bytes.length || bytes.length > limit || bytes.toString('base64') !== text) throw new Error();
  return bytes;
};
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
function checkedJob(job) {
  if (!exact(job, ['digest','files']) || typeof job.digest !== 'string' || !shaPattern.test(job.digest) ||
      !Array.isArray(job.files) || job.files.length > 2 + 3 + sourceLimits.modules) throw new Error();
  const files = new Map();
  for (const row of job.files) {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' || files.has(row[0])) throw new Error();
    const [path, encoded] = row;
    const limit = assetPath.test(path) ? v2Limits.image : modulePath.test(path) ? sourceLimits.moduleBytes :
      [entryV2, planPath].includes(path) ? v2Limits.data : 0;
    if (!limit) throw new Error();
    files.set(path, decode(encoded, limit));
  }
  const { digest } = job;
  const index = [...files].sort(([a], [b]) => a < b ? -1 : 1).map(([path, bytes]) => [path, bytes.length, hash(bytes)]);
  if (hash(JSON.stringify(index)) !== digest || !files.get(entryV2)?.equals(trustedEntry)) throw new Error();
  const plan = JSON.parse(utf8.decode(files.get(planPath)));
  const assets = [...files.keys()].filter((path) => assetPath.test(path));
  const ids = assets.map((path) => path.slice(7, -4));
  const quotes = Array.isArray(plan?.requirements) ? plan.requirements.map((r) => r?.quote).join('\n') : '';
  if (assets.length > 3 || !planValid(plan, quotes, ids)) throw new Error();
  const modules = [...files].filter(([path]) => modulePath.test(path));
  if (!candidateValid({ modules: modules.map(([path, bytes]) => ({ path, code: utf8.decode(bytes) })) })) throw new Error();
  return { digest, cases: plan.cases, payload: { entry: trustedEntry.toString('base64'),
    controls: plan.controls, appearance: { language: 'en', theme: 'light' },
    modules: modules.map(([path, bytes]) => [path, bytes.toString('base64')]),
    images: assets.map((path, i) => [ids[i], files.get(path).toString('base64')]) } };
}

process.umask(0o077);
await rm(queuePath, { force: true });
const sandbox = await sandboxStatus(AbortSignal.timeout(qaBudget.sandbox)).catch(() => null);
console.log(JSON.stringify({ event: 'qa_sandbox_check', sandbox }));
if (!sandbox?.pidNamespace || !sandbox.networkNamespace || !sandbox.seccomp || !sandbox.tsync) process.exit(1);
let serving = false;
const server = createServer({ pauseOnConnect: true }, (socket) => {
  socket.on('error', () => {});
  if (serving) { socket.destroy(); return; }
  serving = true;
  const closed = new AbortController();
  socket.on('close', () => closed.abort());
  const timeout = AbortSignal.timeout(qaBudget.worker);
  const signal = AbortSignal.any([closed.signal, timeout]);
  void (async () => {
    let response, stage = 'queue';
    try {
      const job = checkedJob(await receive(socket, requestLimit, signal));
      stage = 'launch';
      response = await replayCases(job, signal);
      signal.throwIfAborted();
    } catch (error) {
      const replayError = error instanceof ReplayError;
      response = { error: timeout.aborted ? 'QA_TIMEOUT' : replayError ? error.code : stage === 'queue' ? 'QA_REQUEST_INVALID' : 'BROWSER_PROTOCOL',
        scenario: replayError ? error.scenario : -1, instruction: replayError ? error.instruction : -1,
        evidence: replayError ? error.evidence : { stage } };
      console.log(JSON.stringify({ event: 'qa_failed', code: response.error, stage: response.evidence?.stage ?? stage,
        scenario: response.scenario, instruction: response.instruction }));
    }
    if (closed.signal.aborted) return;
    const wire = JSON.stringify(response);
    if (Buffer.byteLength(wire) + 1 > replyLimit) socket.end('{"error":"VISUAL_CAPTURE"}\n');
    else socket.end(`${wire}\n`);
  })().catch(() => socket.destroy()).finally(() => { serving = false; });
});
server.maxConnections = 2;
server.listen(queuePath, () => { void chmod(queuePath, 0o600); });
