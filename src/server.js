import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { checkDatabase, loadMigrations, migrate, openDatabase } from './db.js';
import { openStorage } from './storage.js';

let stage = 'configuration';
let db;
let storage;
let app;

function closeDependencies() {
  try {
    storage?.close();
  } finally {
    db?.close();
  }
}

try {
  const config = loadConfig();
  stage = 'database';
  const migrations = loadMigrations();
  db = openDatabase(config.sqlitePath);
  migrate(db, migrations);
  const verifyDatabase = () => checkDatabase(db, migrations);
  verifyDatabase();

  stage = 'storage';
  storage = openStorage(config.storage);
  await storage.check();

  stage = 'http';
  app = createApp({ db, storage, appOrigin: config.appOrigin, runtimeOrigin: config.runtimeOrigin,
    checkDatabase: verifyDatabase, model: config.model, closeDependencies });
  await app.listen({ host: '0.0.0.0', port: 8080 });
  console.log(JSON.stringify({ service: 'app', event: 'listening', port: 8080 }));
  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    try {
      await app.close();
    } catch {
      console.error(JSON.stringify({ service: 'app', event: 'shutdown_failed' }));
      process.exitCode = 1;
    }
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
} catch {
  console.error(JSON.stringify({ service: 'app', event: 'startup_failed', stage }));
  process.exitCode = 1;
  try {
    if (app) await app.close();
    else closeDependencies();
  } catch {
    console.error(JSON.stringify({ service: 'app', event: 'shutdown_failed' }));
  }
}
