import { loadPersistenceConfig } from '../../src/config.js';
import { checkDatabase, loadMigrations, openDatabase } from '../../src/db.js';
import { openStorage } from '../../src/storage.js';
import { reviewerGames, seedPublicGame } from './seed-coastal-post.mjs';

let db;
let storage;
let stage = 'app persistence configuration';
try {
  const config = loadPersistenceConfig();
  stage = 'SQLite migrations';
  db = openDatabase(config.sqlitePath);
  checkDatabase(db, loadMigrations());
  stage = 'object storage';
  storage = openStorage(config.storage);
  await storage.check();
  for (const slug of reviewerGames) {
    stage = slug;
    console.log(JSON.stringify(await seedPublicGame(db, storage, config, slug)));
  }
} catch (error) {
  const messages = new Set(['Public game or version ID collision', 'Coastal Post fixture owner collision',
    'Stored game differs from the public export', 'Public game publication is missing', 'Demo owner collision',
    'Demo game collision', 'Demo version collision']);
  const code = ['ARTIFACT_INTEGRITY', 'ARTIFACT_UNAVAILABLE'].includes(error.code) ? error.code : undefined;
  console.error(JSON.stringify({ event: 'reviewer_seed_failed', stage, code,
    ...(messages.has(error.message) && { reason: error.message }) }));
  process.exitCode = 1;
} finally {
  storage?.close();
  db?.close();
}
