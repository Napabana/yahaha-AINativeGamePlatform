import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { migrate, openDatabase } from '../src/db.js';
import { demos, owner, sceneFor } from '../scripts/product/demo-scenes.mjs';
import { seedDemos } from '../scripts/product/seed-demos.mjs';

function fixture(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  migrate(db);
  const objects = new Map();
  let blocked = false;
  const storage = {
    bucket: 'test-demos',
    async putObject(key, type, bytes) {
      if (blocked && key.endsWith('/manifest.json')) throw new Error('Simulated interrupted write');
      if (objects.has(key)) return false;
      objects.set(key, { type, bytes: Buffer.from(bytes) });
      return true;
    },
    async readObject(key, type, size) {
      const value = objects.get(key);
      if (!value) return null;
      return value.type === type && value.bytes.length <= size ? { bytes: Buffer.from(value.bytes) } : { corrupt: true };
    },
  };
  const config = { manifestKey: randomBytes(32).toString('hex'), manifestKeyId: 'test' };
  return { db, objects, seed: () => seedDemos(db, storage, config), setBlocked: (value) => { blocked = value; } };
}

function insertUnrelatedUser(db, email) {
  db.prepare('INSERT INTO users VALUES (?,?,?,?,?)').run('other', email, 'Existing user', 'disabled-for-test', new Date().toISOString());
}

test('seed resumes a partial object write and publishes each immutable handmade fixture once', async (t) => {
  const { db, objects, seed, setBlocked } = fixture(t);
  insertUnrelatedUser(db, 'other@example.test');
  setBlocked(true);
  await assert.rejects(seed());
  assert.equal(db.prepare('SELECT count(*) AS n FROM games').get().n, 0);
  assert.ok(objects.size > 0);
  setBlocked(false);
  const [first, concurrent] = await Promise.all([seed(), seed()]);
  const second = await seed();
  assert.equal([...first, ...concurrent].filter(({ created }) => created).length, 2);
  assert.equal(first.length, 2);
  assert.deepEqual(second, first.map((row) => ({ ...row, created: false })));
  assert.deepEqual(demos.map((demo) => sceneFor(demo).rules.win.kind), ['collect', 'reachExit']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM publish_records').get().n, 2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM generation_tasks').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM bundle_artifacts').get().n, 8);
  assert.equal(db.prepare('SELECT display_name AS name FROM users WHERE id=?').get('other').name, 'Existing user');
  const key = `bundles/${first[0].gameId}/${first[0].versionId}/scene.json`;
  objects.get(key).bytes[0] ^= 1;
  await assert.rejects(seed(), { code: 'ARTIFACT_INTEGRITY' });
  assert.equal(db.prepare('SELECT count(*) AS n FROM publish_records').get().n, 2);
});

test('reserved email collision fails before creating objects or editing an existing user', async (t) => {
  const { db, objects, seed } = fixture(t);
  insertUnrelatedUser(db, owner.email);
  await assert.rejects(seed(), /Demo owner collision/);
  assert.equal(objects.size, 0);
  assert.equal(db.prepare('SELECT id FROM users WHERE email=?').get(owner.email).id, 'other');
});
