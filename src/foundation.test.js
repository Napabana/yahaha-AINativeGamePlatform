import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createApp } from './app.js';
import { checkDatabase, loadMigrations, migrate, openDatabase } from './db.js';

const migrations = loadMigrations();

function temporaryDatabase(t) {
  const dir = mkdtempSync(join(tmpdir(), 'yahaha-db-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return join(dir, 'test.sqlite');
}

function migrationFiles(t) {
  const path = temporaryDatabase(t);
  const dir = join(dirname(path), 'migrations');
  mkdirSync(dir);
  const from = pathToFileURL(dir + sep);
  const write = (lineEnding) => {
    for (const { name, sql } of migrations) {
      writeFileSync(new URL(name, from), sql.replace(/\r?\n/g, lineEnding));
    }
    return loadMigrations(from);
  };
  return { path, from, write };
}

const digest = (sql) => createHash('sha256').update(sql).digest('hex');
const history = (db) => db.prepare('SELECT * FROM schema_migrations ORDER BY version').all();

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

for (const [direction, original, replacement] of [['CRLF to LF', '\r\n', '\n'], ['LF to CRLF', '\n', '\r\n']]) {
  test(`legacy migration history survives reopening from ${direction} and rejects edited SQL`, (t) => {
    const { path, from, write } = migrationFiles(t);
    const source = write(original);
    const first = openDatabase(path);
    let recorded;
    try {
      // Reproduce the old runner's exact-byte digests independently of the current loader.
      first.exec(`CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL
      ) STRICT`);
      const insert = first.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?, ?)');
      for (const { version, name, sql } of source) {
        first.exec(sql);
        insert.run(version, name, digest(sql), '2026-12-07T00:00:00.000Z');
      }
      first.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?)').run('existing', 'seed@example.test', 'Seed', 'disabled', '2026-12-07');
      recorded = history(first);
    } finally {
      first.close();
    }

    const alternate = write(replacement);
    assert.notEqual(digest(alternate[0].sql), recorded[0].sha256);
    const reopened = openDatabase(path);
    try {
      assert.equal(migrate(reopened, alternate), 0);
      checkDatabase(reopened, alternate);
      assert.deepEqual(history(reopened), recorded);
      assert.equal(reopened.prepare('SELECT email FROM users WHERE id = ?').get('existing').email, 'seed@example.test');

      const edited = alternate.at(-1);
      writeFileSync(new URL(edited.name, from), `${edited.sql}${replacement}CREATE TABLE unexpected_edit (id INTEGER);${replacement}`);
      const changed = loadMigrations(from);
      assert.throws(() => migrate(reopened, changed), /Migration history mismatch/);
      assert.throws(() => checkDatabase(reopened, changed), /Migration history mismatch/);
      assert.deepEqual(history(reopened), recorded);
      assert.equal(reopened.prepare("SELECT name FROM sqlite_schema WHERE name = 'unexpected_edit'").get(), undefined);
    } finally {
      reopened.close();
    }
  });
}

test('new migrations record LF digests even when applied from CRLF files', (t) => {
  const { path, write } = migrationFiles(t);
  const crlf = write('\r\n');
  const db = openDatabase(path);
  try {
    assert.equal(migrate(db, crlf), crlf.length);
    assert.deepEqual(history(db).map(({ sha256 }) => sha256), crlf.map(({ sql }) => digest(sql.replace(/\r\n/g, '\n'))));
    assert.equal(migrate(db, write('\n')), 0);
  } finally {
    db.close();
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

test('health routes distinguish pending migrations, storage, model configuration and liveness', async (t) => {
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
