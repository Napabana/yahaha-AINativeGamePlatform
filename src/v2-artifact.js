import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { ApiError, sha256 } from './http.js';
import { qaInfrastructureErrors } from './v2-queue.js';
import { candidateValid, entryV2, exact, modulePath, planPath, qaPath, qaValid, shotPath } from './web/v2-contract.js';

const json = (value) => Buffer.from(JSON.stringify(value));
const invalid = () => new ApiError(502, 'ARTIFACT_INTEGRITY', 'The stored game failed its browser evidence check.');
export const settingsPath = 'controls.json';
export const digestFor = (files) => sha256(JSON.stringify([...files].sort(([a], [b]) => a < b ? -1 : 1)
  .map(([path, bytes]) => [path, bytes.length, sha256(bytes)])));

export async function buildV2({ plan, candidate, assets, readAsset, signal }) {
  if (!candidateValid(candidate)) throw invalid();
  const files = new Map([
    [entryV2, await readFile(new URL('./web/runtime-entry.js', import.meta.url))],
    [planPath, json(plan)],
    ...candidate.modules.map(({ path, code }) => [path, Buffer.from(code)]),
  ]);
  for (const asset of assets) files.set(`assets/${asset.id}.png`, await readAsset(asset, signal));
  return { files, digest: digestFor(files) };
}

const workerErrors = new Set([...qaInfrastructureErrors, 'CANDIDATE_RUNTIME', 'INPUT_NO_EFFECT',
  'REPLAY_NONDETERMINISTIC','WRONG_OUTCOME','NO_FRAME_PROGRESS','QA_REQUEST_INVALID']);
async function picture(encoded) {
  if (typeof encoded !== 'string' || encoded.length > 1_400_000) throw invalid();
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) throw invalid();
  const image = sharp(bytes, { limitInputPixels: 640 * 360 });
  const metadata = await image.metadata();
  if (metadata.format !== 'png' || metadata.width !== 640 || metadata.height !== 360) throw invalid();
  return { bytes, image };
}
async function failedReplay(reply, plan) {
  const scenario = Number.isInteger(reply.scenario) && reply.scenario >= 0 && reply.scenario < plan.cases.length ? reply.scenario : -1;
  const instruction = Number.isInteger(reply.instruction) && reply.instruction >= 0 && reply.instruction < (plan.cases[scenario]?.steps.length ?? 0)
    ? reply.instruction : -1;
  const observed = ['playing','win','lose'].includes(reply.evidence?.observed) ? reply.evidence.observed : null;
  const privateFrames = [];
  const frames = [];
  const evidence = reply.evidence?.frames;
  if (scenario >= 0 && Array.isArray(evidence) && evidence.length <= 4) {
    const allowed = new Set(['start','progress','end','idle'].map((stage) => `evidence/${scenario}-${stage}.png`));
    for (const row of evidence) {
      if (!Array.isArray(row) || row.length !== 2 || !allowed.delete(row[0])) continue;
      const [path, encoded] = row;
      try {
        const { bytes } = await picture(encoded);
        frames.push({ path, sha256: sha256(bytes) });
        privateFrames.push([path, encoded]);
      } catch { /* Keep only verified screenshots. */ }
    }
  }
  return { issue: reply.error, scenario, instruction, observed, frames, privateFrames };
}

export async function collectV2({ files, digest }, reply, plan) {
  if (workerErrors.has(reply?.error)) return failedReplay(reply, plan);
  if (!exact(reply, ['report','images']) || !qaValid(reply.report, digest, plan.cases) || !Array.isArray(reply.images)) return { issue: 'QA_MISSING' };
  const expected = new Map(reply.report.replay.flatMap((replay, index) => [
    [`evidence/${index}-start.png`, replay.start], [`evidence/${index}-progress.png`, replay.progress],
    [`evidence/${index}-end.png`, replay.end], ...(replay.without ? [[`evidence/${index}-idle.png`, replay.without]] : []),
  ]));
  if (expected.size !== reply.images.length) return { issue: 'QA_MISSING' };
  const evidence = new Map();
  try {
    for (const row of reply.images) {
      if (!Array.isArray(row) || row.length !== 2 || !expected.has(row[0])) throw invalid();
      const [path, encoded] = row;
      const { bytes, image } = await picture(encoded);
      const sha = sha256(bytes);
      if (sha !== expected.get(path)) throw invalid();
      if (path.endsWith('-start.png')) {
        const { channels } = await image.stats();
        if (channels.slice(0, 3).every(({ stdev }) => stdev < 3)) {
          return { issue: 'BLANK_GAME', scenario: Number(path.match(/\d+/)[0]), instruction: -1, observed: null,
            frames: [{ path, sha256: sha }], privateFrames: [[path, encoded]] };
        }
      }
      evidence.set(path, bytes);
      expected.delete(path);
    }
    const cover = await sharp(evidence.get('evidence/0-start.png')).resize(320, 192, { fit: 'contain' }).png().toBuffer();
    return { report: reply.report, files: new Map([...files, ...evidence, ['assets/cover.png', cover],
      [settingsPath, json({ objective: plan.objective, controls: plan.controls })], [qaPath, json(reply.report)]]) };
  } catch { return { issue: 'VISUAL_CAPTURE' }; }
}

export async function verifyV2(manifest, files) {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const modules = [...files].filter(([path]) => modulePath.test(path)).map(([path, bytes]) => ({ path, code: decoder.decode(bytes) }));
    if (!candidateValid({ modules })) throw invalid();
    const plan = JSON.parse(files.get(planPath).toString('utf8'));
    const report = JSON.parse(files.get(qaPath).toString('utf8'));
    if (!files.get(settingsPath).equals(json({ objective: plan.objective, controls: plan.controls }))) throw invalid();
    const code = new Map([...files].filter(([path]) => !shotPath.test(path) && !['assets/cover.png', settingsPath, qaPath].includes(path)));
    if (!qaValid(report, digestFor(code), plan.cases)) throw invalid();
    for (const [index, replay] of report.replay.entries()) {
      for (const [name, digest] of [['start', replay.start], ['progress', replay.progress], ['end', replay.end], ['idle', replay.without]]) {
        if (!digest) continue;
        const path = `evidence/${index}-${name}.png`;
        if (!manifest.files.some((file) => file.path === path && file.sha256 === digest)) throw invalid();
      }
    }
  } catch { throw invalid(); }
}
