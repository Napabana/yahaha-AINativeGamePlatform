import { loadPersistenceConfig } from '../../src/config.js';
import { checkDatabase, loadMigrations, openDatabase } from '../../src/db.js';
import { openStorage } from '../../src/storage.js';
import { seedCoastalPost } from './seed-coastal-post.mjs';
import { seedDemos } from './seed-demos.mjs';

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
  stage = 'Coastal Post';
  console.log(JSON.stringify(await seedCoastalPost(db, storage, config)));
  stage = 'handmade games';
  for (const game of await seedDemos(db, storage, config)) console.log(JSON.stringify(game));
} catch (error) {
  const messages = new Set(['Coastal Post game or version ID collision', 'Coastal Post fixture owner collision',
    'Stored Coastal Post differs from the public export', 'Coastal Post publication is missing', 'Demo owner collision',
    'Demo game collision', 'Demo version collision']);
  const code = ['ARTIFACT_INTEGRITY', 'ARTIFACT_UNAVAILABLE'].includes(error.code) ? error.code : undefined;
  console.error(JSON.stringify({ event: 'reviewer_seed_failed', stage, code,
    ...(messages.has(error.message) && { reason: error.message }) }));
  process.exitCode = 1;
} finally {
  storage?.close();
  db?.close();
}
