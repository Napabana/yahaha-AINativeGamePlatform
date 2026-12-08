import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const directory = new URL('./migrations/', import.meta.url);

export function loadMigrations(from = directory) {
  const names = readdirSync(from).filter((name) => name.endsWith('.sql')).sort();
  if (names.length === 0) throw new Error('No SQL migrations found');
  return names.map((name, index) => {
    const version = index + 1;
    if (!new RegExp(`^${String(version).padStart(3, '0')}-[a-z0-9-]+\\.sql$`).test(name)) {
      throw new Error('Non-contiguous or invalid migration filename');
    }
    const sql = readFileSync(new URL(name, from), 'utf8');
    const sha256 = createHash('sha256').update(sql).digest('hex');
    return { version, name, sql, sha256 };
  });
}

export function openDatabase(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 1000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function appliedCount(db, migrations) {
  const rows = db.prepare('SELECT version, name, sha256 FROM schema_migrations ORDER BY version').all();
  if (rows.length > migrations.length || rows.some((row, index) => {
    const expected = migrations[index];
    return row.version !== expected.version || row.name !== expected.name || row.sha256 !== expected.sha256;
  })) {
    throw new Error('Migration history mismatch');
  }
  return rows.length;
}

export function migrate(db, migrations = loadMigrations()) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      sha256 TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT`);
    const pending = migrations.slice(appliedCount(db, migrations));
    const insert = db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?, ?)');
    for (const { version, name, sql, sha256 } of pending) {
      db.exec(sql);
      insert.run(version, name, sha256, new Date().toISOString());
    }
    db.exec('COMMIT');
    return pending.length;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function checkDatabase(db, migrations) {
  if (appliedCount(db, migrations) !== migrations.length) throw new Error('Migrations pending');
  db.prepare('SELECT id FROM users LIMIT 1').get();
  db.prepare('SELECT token_hash FROM sessions LIMIT 1').get();
  db.prepare('SELECT id FROM artifacts LIMIT 1').get();
  db.prepare('SELECT key FROM idempotency_keys LIMIT 1').get();
  db.prepare('SELECT subject FROM request_limits LIMIT 1').get();
}
