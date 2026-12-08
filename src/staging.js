import { ApiError, sha256 } from './http.js';

const mismatch = () => new ApiError(502, 'ARTIFACT_INTEGRITY', 'A staged object no longer matches the verified bundle.');

export function stagingStorage(storage, db) {
  const staged = db.prepare(`SELECT 1 FROM trace_events e JOIN generation_checkpoints c ON c.event_id=e.id
    WHERE c.stage='staged_upload' AND e.version_id=? AND e.game_id=? LIMIT 1`);
  return {
    ...storage,
    async putObject(key, type, bytes, signal) {
      const matches = (object) => object?.bytes?.length === bytes.length && sha256(object.bytes) === sha256(bytes);
      const read = () => storage.readObject(key, type, bytes.length, signal);
      signal?.throwIfAborted();
      const existing = await read();
      if (existing) {
        if (!matches(existing)) throw mismatch();
        return false;
      }
      const [, gameId, versionId] = key.split('/');
      if (staged.get(versionId, gameId)) throw mismatch();
      const created = await storage.putObject(key, type, bytes, signal);
      if (created === false && !matches(await read())) throw mismatch();
      return created;
    },
  };
}
