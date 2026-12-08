import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { bundlePath } from './bundles.js';
import { buildV2, collectV2, digestFor, verifyV2 } from './v2-artifact.js';
import { sha256 } from './http.js';
import { candidateValid, planValid } from './web/v2-contract.js';

const brief = 'Slide right to the finish.';
const plan = {
  title: 'Finish Line', description: brief, objective: brief, tags: ['race'], assets: [],
  requirements: [{ quote: brief, design: 'Move the square right until it crosses the line.' }],
  controls: [{ key: 'ArrowRight', en: 'Right', zh: '右' }],
  cases: ['keyboard', 'touch'].map((mode) => ({ name: mode, checks: [0], seed: 1,
    steps: [{ mode, key: 'ArrowRight', ticks: 12 }], expect: 'win' })),
};
const candidate = { modules: [{ path: 'modules/main.js', code: 'export function createGame() {}' }] };

test('v2 contracts require concrete upload mapping, both input modes and a playable entry', () => {
  assert.ok(planValid(plan, brief, []));
  assert.equal(planValid(plan, 'Another brief', []), false);
  assert.equal(planValid(plan, brief, ['upload-id']), false);
  assert.equal(planValid({ ...plan, cases: [plan.cases[0], plan.cases[0]] }, brief, []), false);
  assert.ok(candidateValid(candidate));
  assert.equal(candidateValid({ modules: [{ ...candidate.modules[0], path: 'modules/../main.js' }] }), false);
});

async function png(x) {
  const pixels = Buffer.alloc(640 * 360 * 3);
  for (let y = 140; y < 220; y++) {
    const left = (y * 640 + x) * 3;
    pixels.fill(255, left, left + 80 * 3);
  }
  return sharp(pixels, { raw: { width: 640, height: 360, channels: 3 } }).png().toBuffer();
}

test('evidence is required and binds to the exact playable bytes', async () => {
  const build = await buildV2({ plan, candidate, assets: [] });
  const stages = ['start', 'progress', 'end', 'idle'];
  const frames = await Promise.all([10, 50, 500, 30].map(png));
  const [start, progress, end, without] = frames.map(sha256);
  const report = { digest: build.digest, replay: plan.cases.map(() => ({
    start, progress, end, without, outcome: 'win', inputs: 1, effects: [[end, without]],
  })) };
  const images = plan.cases.flatMap((_, index) => stages.map((stage, i) => [`evidence/${index}-${stage}.png`, frames[i].toString('base64')]));
  assert.equal((await collectV2(build, { report, images: images.slice(1) }, plan)).issue, 'QA_MISSING');
  assert.equal((await collectV2(build, { report: { ...report, digest: '0'.repeat(64) }, images }, plan)).issue, 'QA_MISSING');
  const collected = await collectV2(build, { report, images }, plan);
  assert.equal(collected.issue, undefined);
  const manifest = { files: [...collected.files].map(([path, bytes]) => ({ path, sha256: sha256(bytes) })) };
  await verifyV2(manifest, collected.files);
  const modified = new Map(collected.files).set('modules/main.js', Buffer.from('export const changed = true;'));
  await assert.rejects(verifyV2(manifest, modified), { code: 'ARTIFACT_INTEGRITY' });
  await assert.rejects(verifyV2({ files: manifest.files.filter(({ path }) => path !== 'evidence/0-start.png') }, collected.files), { code: 'ARTIFACT_INTEGRITY' });
  assert.equal(digestFor(new Map([...build.files].reverse())), build.digest);
});

test('public paths serve both runtimes and reserve QA evidence for owners', () => {
  for (const path of ['manifest.json', 'scene.json', 'runtime-entry.js', 'modules/main.js', 'controls.json', 'assets/cover.png']) {
    assert.equal(bundlePath(path, false), true, path);
  }
  for (const path of ['qa.json', 'plan.json', 'evidence/0-start.png']) {
    assert.equal(bundlePath(path, true), true, path);
    assert.equal(bundlePath(path, false), false, path);
  }
  assert.equal(bundlePath('../manifest.json', true), false);
});
