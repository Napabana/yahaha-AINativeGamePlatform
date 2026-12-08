import { randomUUID } from 'node:crypto';
import { checkpointError } from './trace.js';
import { uuid } from './web/scene-contract.js';
import { modulePath, runtimeV2 } from './web/v2-contract.js';

export async function versionGeneration(db, bundle, task, signal) {
  const source = db.prepare('SELECT * FROM game_derivations WHERE task_id=?').get(task.id);
  let baseVersion, draftCode;
  if (source?.kind === 'edit') {
    baseVersion = db.prepare(`SELECT v.*,g.owner_id FROM game_version_details v JOIN games g ON g.id=v.game_id
      WHERE v.game_id=? AND v.version_id=? AND g.owner_id=?`).get(source.source_game_id, source.source_version_id, task.owner_id);
    if (!baseVersion) throw checkpointError();
    const { value } = await bundle.manifest(baseVersion.game_id, baseVersion.version_id, signal);
    if (value.runtime === runtimeV2) {
      const modules = [];
      for (const file of value.files.filter(({ path }) => modulePath.test(path))) {
        modules.push({ path: file.path, source: (await bundle.file(baseVersion.version_id, file, signal)).toString('utf8') });
      }
      draftCode = modules;
    }
  }
  const edit = Boolean(baseVersion);
  const brief = source ? `${task.prompt}\n\n${edit ? 'Requested revision (takes priority where it conflicts with the brief)' : 'Remix instruction'}:\n${source.instruction}` : task.prompt;
  return {
    brief,
    edit,
    codeContext: draftCode ? { originalModules: draftCode } : {},
    fingerprintContext: source ? [source.kind, source.source_game_id, source.source_version_id, source.instruction] : [],
    reserve() {
      if (!edit) return { gameId: randomUUID(), versionId: randomUUID() };
      const gameId = baseVersion.game_id;
      const { number } = db.prepare('SELECT max(version_no)+1 AS number FROM game_versions WHERE game_id=?').get(gameId);
      return { gameId, versionId: randomUUID(), versionNo: number };
    },
    validReservation(ids) {
      if (!uuid.test(ids?.gameId ?? '') || !uuid.test(ids?.versionId ?? '')) return false;
      return edit ? ids.gameId === baseVersion.game_id && Number.isSafeInteger(ids.versionNo) && ids.versionNo > 1 : ids.versionNo === undefined;
    },
    commit(ids, plan, now) {
      const { gameId, versionId, versionNo = 1 } = ids;
      const tags = JSON.stringify(plan.tags);
      if (!edit) db.prepare(`INSERT INTO games(id,owner_id,source_task_id,title,description,tags_json,status) VALUES (?,?,?,?,?,?,'draft')`)
        .run(gameId, task.owner_id, task.id, plan.title, plan.description, tags);
      db.prepare("INSERT INTO game_versions(id,game_id,version_no,status,created_at) VALUES (?,?,?,'draft',?)")
        .run(versionId, gameId, versionNo, now);
      db.prepare('INSERT INTO game_version_sources VALUES (?,?,?,?,?)').run(versionId, task.id, plan.title, plan.description, tags);
    },
  };
}
