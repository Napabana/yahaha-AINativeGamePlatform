import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { checkDatabase, loadMigrations, migrate, openDatabase } from './db.js';

const migrations = loadMigrations();

function temporaryDatabase(t) {
  const dir = mkdtempSync(join(tmpdir(), 'yahaha-db-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return join(dir, 'test.sqlite');
}

test('migrations persist, reapply cleanly and enforce foreign keys', (t) => {
  const path = temporaryDatabase(t);
  const first = openDatabase(path);
  try {
    assert.equal(first.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(migrate(first, migrations.slice(0, 1)), 1);
    first.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?)').run('existing', 'seed@example.test', 'Seed', 'disabled', '2026-12-07');
    first.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run('fixture', 'existing', '2027-01-01');
    assert.equal(migrate(first, migrations), migrations.length - 1);
    checkDatabase(first, migrations);
    assert.equal(first.prepare('SELECT user_id FROM sessions WHERE token_hash = ?').get('fixture').user_id, 'existing');
    assert.equal(first.prepare('SELECT email FROM users WHERE id = ?').get('existing').email, 'seed@example.test');
  } finally {
    first.close();
  }
  const reopened = openDatabase(path);
  try {
    assert.equal(migrate(reopened, migrations), 0);
    assert.throws(() => reopened.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run('token', 'missing', '2027-01-01'), /FOREIGN KEY/);
    const modified = migrations.map((entry) => ({ ...entry, sha256: 'changed' }));
    assert.throws(() => migrate(reopened, modified), /history mismatch/);
  } finally {
    reopened.close();
  }
});

test('failed migration rolls back schema and history changes', (t) => {
  const db = openDatabase(temporaryDatabase(t));
  try {
    const broken = { version: migrations.length + 1, name: '003-broken.sql', sha256: 'test',
      sql: 'CREATE TABLE temporary_state (id INTEGER); INVALID SQL;' };
    assert.throws(() => migrate(db, [...migrations, broken]));
    assert.equal(db.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name IN ('temporary_state', 'schema_migrations', 'users')").get().count, 0);
    assert.equal(migrate(db, migrations), migrations.length);
  } finally {
    db.close();
  }
});

test('health routes distinguish pending migrations, storage failure and liveness', async (t) => {
  const db = openDatabase(temporaryDatabase(t));
  migrate(db, migrations);
  let expected = [...migrations, { version: migrations.length + 1 }];
  let storageDown = false;
  let probes = 0;
  const app = createApp({
    db, appOrigin: 'http://localhost:8080', runtimeOrigin: 'http://127.0.0.1:8081',
    checkDatabase: () => checkDatabase(db, expected),
    storage: { check: async () => {
      probes += 1;
      if (storageDown) throw new Error('test detail must stay private');
    } },
    model: { digest: '' },
    closeDependencies: () => db.close(),
  });
  try {
    const notMigrated = await app.inject('/health/ready');
    assert.equal(notMigrated.statusCode, 503);
    assert.equal(probes, 0);
    expected = migrations;
    const ready = await app.inject('/health/ready');
    assert.equal(ready.statusCode, 200);
    assert.deepEqual(ready.json(), { status: 'ok' });
    assert.equal(probes, 1);
    const generation = await app.inject('/health/generation');
    assert.equal(generation.statusCode, 503);
    assert.equal(generation.json().error.code, 'MODEL_UNAVAILABLE');
    storageDown = true;
    const unready = await app.inject('/health/ready');
    assert.equal(unready.statusCode, 503);
    assert.equal(unready.json().error.code, 'SERVICE_NOT_READY');
    assert.equal(unready.json().error.requestId, unready.headers['x-request-id']);
    assert.equal(unready.headers['cache-control'], 'no-store');
    assert.doesNotMatch(unready.body, /private/);
    assert.deepEqual((await app.inject('/health/live')).json(), { status: 'ok' });
    const anonymous = await app.inject({ url: '/api/v1/auth/me', headers: { host: 'localhost:8080' } });
    assert.equal(anonymous.statusCode, 401);
    assert.equal(anonymous.json().error.code, 'AUTH_REQUIRED');
    assert.equal((await app.inject('/api/v1/unknown')).statusCode, 404);
  } finally {
    await app.close();
  }
});

test('startup exits nonzero without required configuration', () => {
  const server = fileURLToPath(new URL('./server.js', import.meta.url));
  const result = spawnSync(process.execPath, [server], { env: { APP_ORIGIN: '' }, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /"stage":"configuration"/);
  assert.doesNotMatch(result.stdout, /listening/);
});
