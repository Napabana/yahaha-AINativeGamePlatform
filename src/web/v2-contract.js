export const runtimeV2 = 'web-game-v2';
export const entryV2 = 'runtime-entry.js';
export const planPath = 'plan.json';
export const qaPath = 'qa.json';
export const jsMime = 'text/javascript';
export const modulePath = /^modules\/[a-z][a-z0-9-]{0,23}\.js$/;
export const shotPath = /^evidence\/[a-z0-9-]{1,40}\.png$/;
export const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Space', 'KeyA', 'KeyD', 'KeyW', 'KeyS', 'KeyX', 'Enter', 'ShiftLeft'];
export const shaPattern = /^[a-f0-9]{64}$/;
export const v2Limits = { total: 24 * 1024 * 1024, manifest: 64 * 1024, data: 64 * 1024, image: 4 * 1024 * 1024, files: 48 };
export const sourceLimits = Object.freeze({ modules: 5, moduleBytes: 64 * 1024, totalBytes: 128 * 1024 });
export const caseStepLimit = 20;
const utf8 = new TextEncoder();
export const exact = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
export const sized = (value, min, max) => typeof value === 'string' && value.trim().length >= min && value.length <= max;
const count = (n, low, high) => Number.isInteger(n) && n >= low && n <= high;

export function planValid(plan, brief, assetIds) {
  if (!exact(plan, ['title','description','tags','objective','requirements','assets','controls','cases']) ||
      !sized(plan.title, 1, 64) || !sized(plan.description, 1, 240) || !sized(plan.objective, 1, 200) ||
      !Array.isArray(plan.tags) || plan.tags.length > 5 || new Set(plan.tags).size !== plan.tags.length ||
      !plan.tags.every((tag) => sized(tag, 1, 20))) return false;
  if (!Array.isArray(plan.assets) || plan.assets.length !== assetIds.length ||
      new Set(plan.assets.map((a) => a?.id)).size !== assetIds.length || !plan.assets.every((a) =>
        exact(a, ['id','purpose']) && assetIds.includes(a.id) && sized(a.purpose, 1, 120))) return false;
  if (!Array.isArray(plan.controls) || plan.controls.length < 1 || plan.controls.length > 8 ||
      new Set(plan.controls.map((c) => c?.key)).size !== plan.controls.length || !plan.controls.every((c) =>
        exact(c, ['key','en','zh']) && keys.includes(c.key) && sized(c.en, 1, 28) && sized(c.zh, 1, 16))) return false;
  if (!Array.isArray(plan.requirements) || !count(plan.requirements.length, 1, 18) ||
      !plan.requirements.every((r) => exact(r, ['quote','design']) && sized(r.quote, 1, 120) && brief.includes(r.quote) && sized(r.design, 1, 200))) return false;
  if (!Array.isArray(plan.cases) || !count(plan.cases.length, 2, 10)) return false;
  const coverage = new Set();
  const controlCoverage = new Set();
  for (const c of plan.cases) {
    if (!exact(c, ['name','checks','seed','steps','expect']) || !sized(c.name, 1, 60) || !count(c.seed, 0, 0x7fffffff) ||
        !['playing','win','lose'].includes(c.expect) || !Array.isArray(c.checks) || !c.checks.length ||
        !c.checks.every((i) => count(i, 0, plan.requirements.length - 1)) ||
        !Array.isArray(c.steps) || !count(c.steps.length, 1, caseStepLimit)) return false;
    let ticks = 0;
    for (const s of c.steps) {
      if (!exact(s, ['ticks','key','mode']) || !count(s.ticks, 1, 3600) ||
          !['wait','keyboard','touch'].includes(s.mode) || (s.mode === 'wait' ? s.key !== '' : !plan.controls.some((x) => x.key === s.key))) return false;
      ticks += s.ticks;
      if (s.mode !== 'wait') controlCoverage.add(s.key);
    }
    if (ticks > 3900) return false;
    c.checks.forEach((i) => coverage.add(i));
  }
  return plan.cases.some((c) => c.expect === 'win' && c.steps.some((s) => s.mode !== 'wait')) &&
    plan.cases.some((c) => c.steps.some((s) => s.mode === 'touch')) && coverage.size === plan.requirements.length &&
    controlCoverage.size === plan.controls.length;
}

export function candidateValid(value) {
  if (!exact(value, ['modules']) || !Array.isArray(value.modules) || !count(value.modules.length, 1, sourceLimits.modules)) return false;
  const paths = new Set();
  let total = 0;
  for (const module of value.modules) {
    if (!exact(module, ['path','code']) || typeof module.path !== 'string' || !modulePath.test(module.path) ||
        !sized(module.code, 10, sourceLimits.moduleBytes) || !module.code.isWellFormed() || paths.has(module.path)) return false;
    const size = utf8.encode(module.code).byteLength;
    total += size;
    if (size > sourceLimits.moduleBytes || total > sourceLimits.totalBytes) return false;
    paths.add(module.path);
  }
  return paths.has('modules/main.js');
}

export function playableFiles(files) {
  return files.filter(({ path }) => path === entryV2 || path === planPath || modulePath.test(path) ||
    (path.startsWith('assets/') && path !== 'assets/cover.png'));
}

export function qaValid(report, digest, cases) {
  return exact(report, ['digest','replay']) && report.digest === digest && Array.isArray(report.replay) &&
    report.replay.length === cases.length && report.replay.every((r, index) => {
      const expected = cases[index];
      return exact(r, ['outcome','start','progress','end','without','inputs','effects']) && r.outcome === expected.expect &&
        ['start','progress','end'].every((key) => shaPattern.test(r[key]) && typeof r[key] === 'string') &&
        r.start !== r.progress && r.inputs === expected.steps.filter((s) => s.mode !== 'wait').length &&
        Array.isArray(r.effects) && r.effects.length === r.inputs && r.effects.every((pair) =>
          Array.isArray(pair) && pair.length === 2 && pair.every((hash) => typeof hash === 'string' && shaPattern.test(hash)) && pair[0] !== pair[1]) &&
        (r.inputs ? typeof r.without === 'string' && shaPattern.test(r.without) && r.end !== r.without : r.without === '');
    });
}
