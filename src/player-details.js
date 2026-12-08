import { bundlePath, publicImportOrigin } from './bundles.js';
import { privateResultAllowed } from './create-output-privacy.js';
import { notFound } from './http.js';
import { settingsPath } from './v2-artifact.js';
import { keys, planPath, qaPath, runtimeV2, sized } from './web/v2-contract.js';

export function publishedBundleInfo(bytes, manifest) {
  const files = manifest.files.filter(({ path }) => bundlePath(path, false));
  // The public V2 endpoint re-signs this exact JSON shape. Both signatures
  // are fixed-length base64url, so the old signature yields the same byte count.
  const manifestBytes = manifest.runtime === runtimeV2
    ? Buffer.byteLength(JSON.stringify({ ...manifest, files })) : bytes.length;
  return {
    bytes: files.reduce((total, file) => total + file.size, manifestBytes),
    includesAssets: files.some(({ path }) => path.startsWith('assets/')),
  };
}

export function playerFields(plan, settings, report) {
  const controls = Array.isArray(settings?.controls) && settings.controls.length <= 8 &&
    settings.controls.every((c) => keys.includes(c?.key) && sized(c.en, 1, 28) && sized(c.zh, 1, 16))
    ? settings.controls.map(({ key, en, zh }) => ({ key, en, zh })) : [];
  const gameplay = sized(settings?.objective, 1, 200) ? settings.objective : null;
  const outcomes = (outcome) => Array.isArray(plan?.cases) && plan.cases.length <= 10 && Array.isArray(report?.replay)
    ? [...new Set(plan.cases.flatMap((scenario, i) => scenario?.expect === outcome &&
      report.replay[i]?.outcome === outcome && sized(scenario.name, 1, 60) ? [scenario.name] : []))] : [];
  return { gameplay, controls, winScenarios: outcomes('win'), lossScenarios: outcomes('lose') };
}

export function registerPlayerDetails(app, { bundle, db }) {
  const published = db.prepare(`SELECT p.version_id,d.source_task_id FROM public_game_versions p
    LEFT JOIN game_version_details d ON d.game_id=p.game_id AND d.version_id=p.version_id WHERE p.game_id=?`);
  app.get('/api/v1/games/:gameId/player-details', async (request) => {
    const { gameId } = request.params;
    const row = published.get(gameId);
    if (!row) throw notFound();
    const versionId = row.version_id;
    const signal = AbortSignal.timeout(8000);
    const { bytes, value } = await bundle.manifest(gameId, versionId, signal);
    const result = { setting: null, ...playerFields(), bundle: publishedBundleInfo(bytes, value) };
    if (value.runtime === runtimeV2) {
      const read = async (path) => JSON.parse((await bundle.file(versionId, value.files.find((file) => file.path === path), signal)).toString('utf8'));
      if (value.origin === publicImportOrigin) {
        Object.assign(result, { setting: value.description, ...playerFields(null, await read(settingsPath)) });
      } else {
        const [plan, settings, report] = await Promise.all([read(planPath), read(settingsPath), read(qaPath)]);
        const fields = {
          setting: sized(plan?.description, 1, 240) && plan.description === value.description ? plan.description : null,
          ...playerFields(plan, settings, report),
        };
        if (!row.source_task_id || privateResultAllowed(db, row.source_task_id, 'plan', fields)) Object.assign(result, fields);
      }
    }
    if (published.get(gameId)?.version_id !== versionId) throw notFound();
    return result;
  });
}
