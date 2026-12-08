import { ApiError, notFound } from './http.js';
import { bundlePath } from './bundles.js';
import { jsMime } from './web/v2-contract.js';

export function registerAdminArtifacts(app, { db, bundle, operatorRead }) {
  if (!bundle) return;
  const root = '/api/v1/admin/games/:gameId/versions/:versionId';
  const read = { onRequest: operatorRead };
  const find = db.prepare('SELECT title FROM game_version_details WHERE game_id=? AND version_id=?');
  async function signed(gameId, versionId, signal) {
    const { value, bytes } = await bundle.manifest(gameId,versionId,signal);
    const expected = new Set(['manifest.json', ...value.files.map(({ path }) => path)]);
    const rows = db.prepare('SELECT path FROM bundle_artifacts WHERE version_id=? LIMIT 102').all(versionId);
    if (rows.length !== expected.size || rows.some(({ path }) => !expected.has(path))) {
      throw new ApiError(502,'ARTIFACT_INTEGRITY','The stored inventory does not match the signed manifest.');
    }
    return { value, bytes };
  }
  app.get(`${root}/preview`, read, async ({ params:{gameId,versionId} }) => {
    const version = find.get(gameId,versionId);
    if (!version) throw notFound();
    const bundleBaseUrl = `/api/v1/admin/games/${gameId}/versions/${versionId}/bundle/`;
    return { gameId,versionId,title:version.title,bundleBaseUrl,manifestUrl:`${bundleBaseUrl}manifest.json` };
  });
  app.get(`${root}/bundle/*`, read, async (request, reply) => {
    const { gameId,versionId,'*':path } = request.params;
    if (!find.get(gameId,versionId) || !bundlePath(path,true) || !request.raw.url.split('?')[0].endsWith(`/bundle/${path}`)) throw notFound();
    const signal = AbortSignal.timeout(10_000);
    const { value, bytes } = await signed(gameId,versionId,signal);
    const item = value.files.find((entry) => entry.path === path);
    if (!item && path !== 'manifest.json') throw notFound();
    const data = item ? await bundle.file(versionId,item,signal) : bytes;
    if (!db.prepare('SELECT 1 FROM operators WHERE user_id=?').get(request.user.id)) throw notFound();
    const executable = item?.mimeType === jsMime;
    if (executable) reply.header('Content-Disposition','attachment');
    return reply.header('Content-Security-Policy',"default-src 'none'; sandbox; frame-ancestors 'none'")
      .header('Cross-Origin-Resource-Policy','same-origin').type(executable ? 'application/octet-stream' : item?.mimeType ?? 'application/json')
      .header('Content-Length',data.length).send(data);
  });
}
