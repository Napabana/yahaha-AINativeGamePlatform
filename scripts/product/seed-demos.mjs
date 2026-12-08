import { pathToFileURL } from 'node:url';
import { bundles } from '../../src/bundles.js';
import { loadConfig } from '../../src/config.js';
import { checkDatabase, loadMigrations, openDatabase } from '../../src/db.js';
import { iso, sha256, transaction } from '../../src/http.js';
import { openStorage } from '../../src/storage.js';
import { metadata, schemaIssue, validateScene } from '../../src/web/scene-contract.js';
import { demos, owner, sceneFor, spriteFor } from './demo-scenes.mjs';

// This value cannot satisfy the login verifier's persisted hash format.
const disabled = 'handmade-demo-no-login';

export async function seedDemos(db, storage, config) {
  const bundle = bundles({ ...config, db, storage });
  const ownerRows = db.prepare('SELECT id,email,display_name,password_hash FROM users WHERE id=? OR email=?');
  const find = db.prepare(`SELECT g.owner_id,g.source_task_id,g.title,g.description,g.tags_json,g.status,g.current_version_id,g.published_at,
    v.status AS version_status,v.version_no,p.published_by,p.published_at AS recorded_at
    FROM games g LEFT JOIN game_versions v ON v.game_id=g.id AND v.id=g.current_version_id
    LEFT JOIN publish_records p ON p.game_id=g.id AND p.version_id=v.id WHERE g.id=?`);
  const versionExists = db.prepare('SELECT 1 FROM game_versions WHERE id=?');
  function checkOwner() {
    const rows = ownerRows.all(owner.id, owner.email);
    if (!rows.length) return false;
    const [row] = rows;
    if (rows.length !== 1 || row.id !== owner.id || row.email !== owner.email ||
        row.display_name !== owner.displayName || row.password_hash !== disabled) throw new Error('Demo owner collision');
    return true;
  }
  function existing(demo) {
    const row = find.get(demo.gameId);
    if (!row) {
      if (versionExists.get(demo.versionId)) throw new Error('Demo version collision');
      return null;
    }
    if (!checkOwner() || row.owner_id !== owner.id || row.source_task_id !== null || row.title !== demo.spec.title ||
        row.description !== demo.spec.description || row.tags_json !== JSON.stringify(demo.spec.tags) ||
        row.status !== 'published' || row.current_version_id !== demo.versionId || row.version_status !== 'published' ||
        row.version_no !== 1 || row.published_by !== owner.id || row.recorded_at !== row.published_at) throw new Error('Demo game collision');
    return row.published_at;
  }

  const results = [];
  checkOwner();
  for (const demo of demos) {
    const { gameId, versionId, spriteId, spec } = demo;
    const scene = sceneFor(demo);
    const spritePath = `assets/${spriteId}.png`;
    if (validateScene(scene, [spritePath], demo.win.kind) || Object.keys(metadata).some((key) => schemaIssue(metadata[key], spec[key]))) {
      throw new Error('Invalid demo fixture');
    }
    const sprite = await spriteFor(demo.art, demo.inks);
    const signal = AbortSignal.timeout(45_000);
    let publishedAt = existing(demo);
    let created = false;
    if (!publishedAt) {
      const source = `uploads/demo-seed-v1/${spriteId}/image.png`;
      await storage.putObject(source, 'image/png', sprite, signal);
      const rows = await bundle.create({ scene, spec, assets: [{ id: spriteId, storage_key: source,
        mime_type: 'image/png', size: sprite.length, sha256: sha256(sprite) }], gameId, versionId, signal });
      // All object writes are conditional. A retry after a partial write accepts identical bytes.
      publishedAt = transaction(db, () => {
        const prior = existing(demo);
        if (prior) return prior;
        const now = iso();
        if (!checkOwner()) db.prepare('INSERT INTO users VALUES (?,?,?,?,?)').run(owner.id, owner.email, owner.displayName, disabled, now);
        db.prepare(`INSERT INTO games(id,owner_id,title,description,tags_json,status) VALUES (?,?,?,?,?,'draft')`)
          .run(gameId, owner.id, spec.title, spec.description, JSON.stringify(spec.tags));
        db.prepare("INSERT INTO game_versions VALUES (?,?,1,'published',?)").run(versionId, gameId, now);
        const add = db.prepare('INSERT INTO bundle_artifacts VALUES (?,?,?,?,?,?,?)');
        for (const row of rows) add.run(versionId, row.path, row.bucket, row.storage_key, row.size, row.mime_type, row.sha256);
        db.prepare("UPDATE games SET status='published', current_version_id=?,published_at=? WHERE id=?").run(versionId, now, gameId);
        db.prepare('INSERT INTO publish_records VALUES (?,?,?,?)').run(gameId, versionId, owner.id, now);
        created = true;
        return now;
      });
    }
    const { value } = await bundle.manifest(gameId, versionId, signal);
    const expected = new Map([['scene.json', sha256(JSON.stringify(scene))], [spritePath, sha256(sprite)]]);
    if (value.title !== spec.title || value.description !== spec.description || JSON.stringify(value.tags) !== JSON.stringify(spec.tags) ||
        value.version !== 1 || value.files.length !== 3 || [...expected].some(([path, hash]) =>
          !value.files.some((file) => file.path === path && file.sha256 === hash))) throw new Error('Unexpected stored demo');
    for (const file of value.files) await bundle.file(versionId, file, signal);
    results.push({ source: 'handmade', taskId: null, gameId, versionId, publishedAt, created });
  }
  return results;
}

async function main() {
  let db;
  let storage;
  let stage = 'configuration';
  try {
    const config = loadConfig();
    stage = 'database';
    db = openDatabase(config.sqlitePath);
    checkDatabase(db, loadMigrations());
    stage = 'storage';
    storage = openStorage(config.storage);
    await storage.check();
    stage = 'fixtures';
    for (const row of await seedDemos(db, storage, config)) console.log(JSON.stringify(row));
  } catch {
    console.error(JSON.stringify({ event: 'demo_seed_failed', stage }));
    process.exitCode = 1;
  } finally {
    storage?.close();
    db?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
