import { createHmac, timingSafeEqual } from 'node:crypto';
import sharp from 'sharp';
import { privateResultAllowed } from './create-output-privacy.js';
import { ApiError, sha256 } from './http.js';
import { metadata, schemaIssue, spritePattern, spriteReferences, uuid } from './web/scene-contract.js';
import { entryV2, exact, jsMime, modulePath, planPath, qaPath, runtimeV2, shaPattern, shotPath, v2Limits } from './web/v2-contract.js';
import { settingsPath, verifyV2 } from './v2-artifact.js';

const cover = 'assets/cover.png';
const legacyEntry = 'scene.json';
const json = 'application/json';
const png = 'image/png';
const versionFields = ['schemaVersion','gameId','versionId','version','runtime','entry','title','description','tags','cover','files'];
export const publicImportOrigin = 'previously-published-create';
const canonical = (value) => value === null || typeof value !== 'object' ? JSON.stringify(value) :
  Array.isArray(value) ? `[${value.map(canonical).join(',')}]` :
    `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
const sign = (value, key) => createHmac('sha256', Buffer.from(key, 'hex')).update(canonical(value)).digest('base64url');
const integrity = () => new ApiError(502, 'ARTIFACT_INTEGRITY', 'The stored game failed its integrity check.');
const unavailable = () => new ApiError(502, 'ARTIFACT_UNAVAILABLE', 'The stored game could not be loaded. Try again.');

function format(path, v2) {
  if (path === cover || spritePattern.test(path) || (v2 && shotPath.test(path))) return [png, v2Limits.image];
  if (v2 && (path === entryV2 || modulePath.test(path))) return [jsMime, v2Limits.data];
  if (v2 ? [planPath, qaPath, settingsPath].includes(path) : path === legacyEntry) return [json, v2Limits.data];
  return [];
}
export function bundlePath(path, privateAccess) {
  if (path === 'manifest.json') return true;
  if (!privateAccess && (path === planPath || path === qaPath || shotPath.test(path))) return false;
  return Boolean(format(path, true)[0] || path === legacyEntry);
}

async function readVerified(storage, row, signal, { missingIsCorrupt = false } = {}) {
  let object;
  try { object = await storage.readObject(row.storage_key, row.mime_type, row.size, signal); } catch { throw unavailable(); }
  if (!object) throw missingIsCorrupt ? integrity() : unavailable();
  if (!object.bytes || object.bytes.length !== row.size || sha256(object.bytes) !== row.sha256) throw integrity();
  return object.bytes;
}

async function makeCover(scene) {
  const width = 320, height = 192;
  const colors = Object.fromEntries(Object.entries(scene.palette).map(([key, value]) => [key, Buffer.from(value.slice(1), 'hex')]));
  const raw = Buffer.alloc(width * height * 3);
  const paint = (x, y, w, h, color) => {
    for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) color.copy(raw, (yy * width + xx) * 3);
  };
  paint(0, 0, width, height, colors.background);
  const cell = Math.max(2, Math.floor(Math.min((width - 24) / scene.grid.width, (height - 24) / scene.grid.height)));
  const left = Math.floor((width - scene.grid.width * cell) / 2);
  const top = Math.floor((height - scene.grid.height * cell) / 2);
  const tile = (point, color) => paint(left + point.x * cell, top + point.y * cell, cell - 1, cell - 1, color);
  for (const wall of scene.grid.walls) tile(wall, colors.wall);
  for (const entity of scene.entities) tile(entity, colors.accent);
  tile(scene.player, colors.player);
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

function checkFiles(files, v2, publicOnly = false) {
  if (!Array.isArray(files) || files.length > (v2 ? v2Limits.files : 5)) throw integrity();
  let total = 0;
  let previous = '';
  for (const file of files) {
    if (!exact(file, ['path','mimeType','size','sha256']) || typeof file.path !== 'string' || file.path <= previous) throw integrity();
    const [mime, max] = format(file.path, v2);
    if (!mime || file.mimeType !== mime || (publicOnly && !bundlePath(file.path, false)) ||
        !Number.isSafeInteger(file.size) || file.size < 1 || file.size > max ||
        typeof file.sha256 !== 'string' || !shaPattern.test(file.sha256)) throw integrity();
    previous = file.path;
    total += file.size;
  }
  const required = v2 ? [cover, entryV2, settingsPath, 'modules/main.js', ...(publicOnly ? [] : [planPath, qaPath])] : [cover, legacyEntry];
  if (total > (v2 ? v2Limits.total : 14 * 1024 * 1024) || !required.every((path) => files.some((file) => file.path === path))) throw integrity();
}

function checkVersion(value, v2) {
  if (value.schemaVersion !== (v2 ? 2 : 1) || value.runtime !== (v2 ? runtimeV2 : 'canvas-2d-v1') ||
      value.entry !== (v2 ? entryV2 : legacyEntry) || !Number.isSafeInteger(value.version) || value.version < 1 || value.cover !== cover ||
      Object.keys(metadata).some((key) => schemaIssue(metadata[key], value[key])) || new Set(value.tags).size !== value.tags.length) throw integrity();
}

// The trusted, file-backed installer validates the unsigned export before resolving any paths.
export function checkPublicVersion(value) {
  if (!exact(value, versionFields) || ![value.gameId, value.versionId].every((id) => typeof id === 'string' && uuid.test(id))) throw integrity();
  checkVersion(value, true);
  checkFiles(value.files, true, true);
}

export function bundles({ db, storage, manifestKey, manifestKeyId }) {
  const index = db.prepare('SELECT * FROM bundle_artifacts WHERE version_id=? AND path=?');
  const readAsset = (row, signal) => readVerified(storage, row, signal);
  async function store(unsigned, files, signal, verifyOnly = false) {
    const { gameId, versionId } = unsigned;
    const rows = [];
    async function write(path, mimeType, bytes) {
      const row = { path, bucket: storage.bucket, storage_key: `bundles/${gameId}/${versionId}/${path}`,
        mime_type: mimeType, size: bytes.length, sha256: sha256(bytes) };
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        try {
          if (!verifyOnly) await storage.putObject(row.storage_key, mimeType, bytes, signal);
          await readVerified(storage, row, signal, { missingIsCorrupt: verifyOnly });
          break;
        } catch (error) { if (attempt || error.code === 'ARTIFACT_INTEGRITY') throw error; }
      }
      rows.push(row);
    }
    for (const { path, mimeType } of unsigned.files) await write(path, mimeType, files.get(path));
    await write('manifest.json', json, Buffer.from(canonical({ ...unsigned, signature: sign(unsigned, manifestKey) })));
    return rows;
  }
  async function create({ scene, files, spec, assets, gameId, versionId, versionNo = 1, signal, verifyOnly = false }) {
    const v2 = Boolean(files);
    const entry = v2 ? entryV2 : legacyEntry;
    if (!v2) {
      files = new Map([[entry, Buffer.from(JSON.stringify(scene))], [cover, await makeCover(scene)]]);
      for (const path of spriteReferences(scene)) {
        const asset = assets.find((item) => `assets/${item.id}.png` === path);
        files.set(path, await readAsset(asset, signal));
      }
    }
    const items = [...files.keys()].sort().map((path) => ({ path, mimeType: format(path, v2)[0], size: files.get(path).length, sha256: sha256(files.get(path)) }));
    checkFiles(items, v2);
    const unsigned = { schemaVersion: v2 ? 2 : 1, gameId, versionId, version: versionNo, runtime: v2 ? runtimeV2 : 'canvas-2d-v1', entry,
      title: spec.title, description: spec.description, tags: spec.tags, cover, keyId: manifestKeyId, files: items };
    if (v2) await verifyV2(unsigned, files);
    return store(unsigned, files, signal, verifyOnly);
  }
  async function importPublicVersion(value, files, signal) {
    checkPublicVersion(value);
    if (files.size !== value.files.length || value.files.some(({ path, size, sha256: hash }) => {
      const bytes = files.get(path);
      return !Buffer.isBuffer(bytes) || bytes.length !== size || sha256(bytes) !== hash;
    })) throw integrity();
    return store({ ...value, keyId: manifestKeyId, origin: publicImportOrigin }, files, signal);
  }

  async function manifest(gameId, versionId, signal) {
    const row = index.get(versionId, 'manifest.json');
    if (!row) throw unavailable();
    if (row.size > v2Limits.manifest || row.mime_type !== json) throw integrity();
    const bytes = await readVerified(storage, row, signal);
    let value;
    try { value = JSON.parse(bytes.toString('utf8')); } catch { throw integrity(); }
    const publicOnly = value?.origin === publicImportOrigin;
    if (!exact(value, [...versionFields, 'keyId', 'signature', ...(publicOnly ? ['origin'] : [])])) throw integrity();
    const { signature, ...unsigned } = value;
    const v2 = value.runtime === runtimeV2;
    if (value.keyId !== manifestKeyId || typeof signature !== 'string' || !/^[\w-]{43}$/.test(signature) ||
        !timingSafeEqual(Buffer.from(signature), Buffer.from(sign(unsigned, manifestKey))) || value.gameId !== gameId || value.versionId !== versionId ||
        (publicOnly && !v2)) throw integrity();
    checkVersion(value, v2);
    checkFiles(value.files, v2, publicOnly);
    return { bytes, value };
  }
  async function file(versionId, expected, signal) {
    const row = index.get(versionId, expected.path);
    if (!row) throw unavailable();
    if (row.size !== expected.size || row.sha256 !== expected.sha256 || row.mime_type !== expected.mimeType) throw integrity();
    return readVerified(storage, row, signal);
  }
  async function verifyPublish(gameId, versionId, signal) {
    const { value } = await manifest(gameId, versionId, signal);
    // An already published export cannot serve as evidence for an owner Publish operation.
    if (value.origin === publicImportOrigin) throw integrity();
    const files = new Map();
    for (const item of value.files) files.set(item.path, await file(versionId, item, signal));
    if (value.runtime !== runtimeV2) return;
    await verifyV2(value, files);
    const version = db.prepare('SELECT source_task_id,title,description,tags_json FROM game_version_details WHERE game_id=? AND version_id=?').get(gameId, versionId);
    if (!version?.source_task_id) return;
    const text = [version.title, version.description, version.tags_json, value.title, value.description, value.tags];
    for (const [path, bytes] of files) {
      if (path === planPath || path === settingsPath) text.push(JSON.parse(bytes.toString('utf8')));
      if (modulePath.test(path)) text.push(bytes.toString('utf8'));
    }
    if (!privateResultAllowed(db, version.source_task_id, 'plan', text)) throw integrity();
  }
  return { create, importPublicVersion, manifest, file, readAsset, verifyPublish };
}
