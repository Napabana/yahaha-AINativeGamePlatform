import { readFile } from 'node:fs/promises';
import { bundlePath, bundles, checkPublicVersion, publicImportOrigin } from '../../src/bundles.js';
import { iso, transaction } from '../../src/http.js';

export const reviewerGames = ['windline-27', 'midnight-mart', 'coastal-post'];
// An install-local, non-login account. None of these fields come from the source installation.
const owner = { id: '597b7ee6-8e13-4dea-a7a5-029168c898ae', email: 'coastal-post-fixture@example.test',
  displayName: 'Previously published Create demo', password: 'public-fixture-no-login' };

export function seedCoastalPost(db, storage, config) {
  return seedPublicGame(db, storage, config, 'coastal-post');
}

export async function seedPublicGame(db, storage, config, slug) {
  if (!reviewerGames.includes(slug)) throw new Error('Unknown reviewer game');
  const directory = new URL('./fixtures/' + slug + '/', import.meta.url);
  const exported = JSON.parse(await readFile(new URL('public-version.json', directory), 'utf8'));
  checkPublicVersion(exported);
  const { gameId, versionId, version, title, description, tags } = exported;
  const bundle = bundles({ ...config, db, storage });
  const gameById = db.prepare('SELECT 1 FROM games WHERE id=?');
  const versionById = db.prepare('SELECT 1 FROM game_versions WHERE id=?');
  const find = db.prepare(`SELECT g.published_at, v.version_no FROM public_game_versions p
    JOIN games g ON g.id=p.game_id JOIN game_versions v ON v.game_id=p.game_id AND v.id=p.version_id
    JOIN publish_records r ON r.game_id=p.game_id AND r.version_id=p.version_id
    WHERE p.game_id=? AND p.version_id=?`);
  const findOwner = db.prepare('SELECT id,email,display_name,password_hash FROM users WHERE id=? OR email=?');
  function existing() {
    const row = find.get(gameId, versionId);
    if (row?.version_no === version) return row.published_at;
    if (gameById.get(gameId) || versionById.get(versionId)) throw new Error('Public game or version ID collision');
    return null;
  }
  function ownerExists() {
    const rows = findOwner.all(owner.id, owner.email);
    if (!rows.length) return false;
    const [row] = rows;
    if (rows.length !== 1 || row.id !== owner.id || row.email !== owner.email ||
        row.display_name !== owner.displayName || row.password_hash !== owner.password) throw new Error('Coastal Post fixture owner collision');
    return true;
  }

  let publishedAt = existing();
  let created = false;
  const signal = AbortSignal.timeout(45_000);
  if (!publishedAt) {
    ownerExists();
    const files = new Map(await Promise.all(exported.files.map(async ({ path }) => [path, await readFile(new URL(path, directory))])));
    // Recheck after disk reads. Object writes are conditional and verified before the DB transaction.
    publishedAt = existing();
    if (!publishedAt) {
      const rows = await bundle.importPublicVersion(exported, files, signal);
      publishedAt = transaction(db, () => {
        const prior = existing();
        if (prior) return prior;
        const now = iso();
        if (!ownerExists()) db.prepare('INSERT INTO users VALUES (?,?,?,?,?)').run(owner.id, owner.email, owner.displayName, owner.password, now);
        db.prepare(`INSERT INTO games(id,owner_id,title,description,tags_json,status) VALUES (?,?,?,?,?,'draft')`)
          .run(gameId, owner.id, title, description, JSON.stringify(tags));
        db.prepare("INSERT INTO game_versions VALUES (?,?,?,'published',?)").run(versionId, gameId, version, now);
        const add = db.prepare('INSERT INTO bundle_artifacts VALUES (?,?,?,?,?,?,?)');
        for (const row of rows) add.run(versionId, row.path, row.bucket, row.storage_key, row.size, row.mime_type, row.sha256);
        db.prepare("UPDATE games SET status='published',current_version_id=?,published_at=? WHERE id=?").run(versionId, now, gameId);
        db.prepare('INSERT INTO publish_records VALUES (?,?,?,?)').run(gameId, versionId, owner.id, now);
        created = true;
        return now;
      });
    }
  }

  // An original full V2 publication may already occupy these IDs. Read only its public artifacts.
  const { value } = await bundle.manifest(gameId, versionId, signal);
  const files = value.files.filter(({ path }) => bundlePath(path, false));
  const matches = files.length === exported.files.length && exported.files.every((file, i) =>
    Object.entries(file).every(([key, field]) => files[i][key] === field));
  if (!matches || value.version !== version || value.runtime !== exported.runtime || value.title !== title ||
      value.description !== description || JSON.stringify(value.tags) !== JSON.stringify(tags)) throw new Error('Stored game differs from the public export');
  for (const file of files) await bundle.file(versionId, file, signal);
  if (!existing()) throw new Error('Public game publication is missing');
  return { source: publicImportOrigin, gameId, versionId, publishedAt, taskId: null, created };
}
