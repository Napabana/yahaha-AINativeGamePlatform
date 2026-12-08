import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../src/app.js';
import { migrate, openDatabase } from '../src/db.js';
import { iso, sha256 } from '../src/http.js';

const origin = 'http://127.0.0.1:18864';
const auth = '/api/v1/auth';
const admin = '/api/v1/admin';
const operators = `${admin}/operators`;
const activation = `${auth}/operator-activation`;
const fixtureAccount = (name) => ({ email: `${name}@example.test`, displayName: name, password: randomUUID() });
const cookie = (res) => res.headers['set-cookie']?.split(';')[0];
const code = (res, expected, name) => {
  assert.equal(res.statusCode, expected);
  assert.equal(res.json().error.code, name);
};

async function fixture(t) {
  const db = openDatabase(':memory:');
  migrate(db);
  const app = createApp({ db, storage: {}, appOrigin: origin, runtimeOrigin: 'http://127.0.0.1:1',
    checkDatabase() {}, startGenerationWorker: false, closeDependencies: () => db.close() });
  t.after(() => app.close());
  const call = (url, { payload, session, sameOrigin = true } = {}) => app.inject({ url,
    method: payload === undefined ? 'GET' : 'POST', payload,
    headers: { host: new URL(origin).host, ...(sameOrigin && { origin }), ...(session && { cookie: session }) },
  });
  const post = (url, payload, session, sameOrigin) => call(url, { payload, session, sameOrigin });
  async function register(account) {
    const res = await post(`${auth}/register`, account);
    assert.equal(res.statusCode, 201);
    return { id: res.json().user.id, session: cookie(res), account };
  }
  const root = await register(fixtureAccount('founding'));
  assert.equal(db.prepare('SELECT count(*) AS n FROM operators').get().n, 0);
  db.prepare('INSERT INTO operators VALUES (?,?)').run(root.id, iso());
  return { db, call, post, register, root };
}

const postLogin = (post, { email, password }, mode, session) => post(`${auth}/login`, { email, password, mode }, session);

test('admin login shares verification, denies regular accounts without issuing or replacing a session, and returns a fixed destination', async (t) => {
  const { db, call, post, root, register } = await fixture(t);
  const member = await register(fixtureAccount('member'));
  code(await post(`${auth}/register`, { ...fixtureAccount('other'), role: 'admin' }), 400, 'INVALID_INPUT');
  const count = () => db.prepare('SELECT count(*) AS n FROM sessions').get().n;
  const before = count();
  const denied = await postLogin(post, member.account, 'admin', member.session);
  code(denied, 403, 'ADMIN_SIGN_IN_DENIED');
  assert.equal(cookie(denied), undefined);
  assert.equal(count(), before);
  assert.equal((await call(`${auth}/me`, { session: member.session })).statusCode, 200);
  code(await postLogin(post, { ...root.account, password: randomUUID() }, 'admin'), 401, 'INVALID_CREDENTIALS');
  code(await call(`${admin}/overview`, { session: member.session }), 403, 'OPERATOR_REQUIRED');
  const normal = await postLogin(post, root.account, 'user');
  assert.equal(normal.statusCode, 200);
  assert.equal(normal.json().operator, true);
  assert.equal(normal.json().redirectTo, undefined);
  assert.equal((await call('/admin', { session: cookie(normal) })).statusCode, 200);
  const signedIn = await postLogin(post, root.account, 'admin', root.session);
  assert.equal(signedIn.statusCode, 200);
  assert.equal(signedIn.json().redirectTo, '/admin');
  assert.equal((await call('/admin', { session: cookie(signedIn) })).statusCode, 200);
  code(await call(`${auth}/me`, { session: root.session }), 401, 'AUTH_REQUIRED');
  const rows = db.prepare("SELECT actor_id,target_id,after_json FROM admin_audit WHERE action='operator-sign-in' ORDER BY id").all();
  assert.ok(rows.some((row) => row.target_id === member.id && JSON.parse(row.after_json).result === 'ADMIN_SIGN_IN_DENIED'));
  assert.ok(rows.some((row) => row.actor_id === root.id && JSON.parse(row.after_json).result === 'ok'));
});

test('operator management requires authorization, confirmation and same origin, and serializes competing revocations', async (t) => {
  const { db, call, post, root, register } = await fixture(t);
  const member = await register(fixtureAccount('successor'));
  const grant = { email: member.account.email, confirmed: true };
  code(await call(operators), 401, 'AUTH_REQUIRED');
  code(await call(operators, { session: member.session }), 403, 'OPERATOR_REQUIRED');
  code(await post(`${operators}/grant`, grant, member.session), 403, 'OPERATOR_REQUIRED');
  code(await post(`${operators}/invite`, grant, member.session), 403, 'OPERATOR_REQUIRED');
  code(await post(`${operators}/revoke`, { userId: root.id, confirmed: true }, member.session), 403, 'OPERATOR_REQUIRED');
  code(await post(`${operators}/grant`, grant, root.session, false), 403, 'BAD_ORIGIN');
  code(await post(`${operators}/grant`, { ...grant, confirmed: false }, root.session), 400, 'INVALID_INPUT');
  code(await post(`${operators}/grant`, { ...grant, email: 'no-match@example.test' }, root.session), 404, 'OPERATOR_ACCOUNT_NOT_FOUND');
  code(await post(`${operators}/revoke`, { userId: root.id, confirmed: true }, root.session), 409, 'LAST_OPERATOR');
  assert.equal((await post(`${operators}/grant`, grant, root.session)).statusCode, 200);
  assert.equal((await call(operators, { session: root.session })).json().items.length, 2);
  assert.equal((await call(`${admin}/overview`, { session: member.session })).statusCode, 200);
  const results = await Promise.all([
    post(`${operators}/revoke`, { userId: root.id, confirmed: true }, root.session),
    post(`${operators}/revoke`, { userId: member.id, confirmed: true }, member.session),
  ]);
  assert.deepEqual(results.map((result) => result.statusCode).sort(), [200, 409]);
  const remaining = db.prepare('SELECT user_id FROM operators').all();
  assert.equal(remaining.length, 1);
  const removed = remaining[0].user_id === root.id ? member : root;
  code(await call(`${admin}/overview`, { session: removed.session }), 403, 'OPERATOR_REQUIRED');
  code(await postLogin(post, removed.account, 'admin'), 403, 'ADMIN_SIGN_IN_DENIED');
  assert.equal((await call(`${auth}/me`, { session: removed.session })).statusCode, 200);
  const audit = db.prepare("SELECT actor_id,target_id,created_at,after_json FROM admin_audit WHERE action='operator-revoke'").all();
  assert.ok(audit.some((row) => row.actor_id === removed.id && row.target_id === removed.id && row.created_at && JSON.parse(row.after_json).result === 'ok'));
  assert.ok(audit.some((row) => JSON.parse(row.after_json).result === 'LAST_OPERATOR'));
});

test('invitations bind one new account, expire, prevent replay and collisions, and keep the secret out of stored audit', async (t) => {
  const { db, call, post, root, register } = await fixture(t);
  async function invite(email) {
    const res = await post(`${operators}/invite`, { email, confirmed: true }, root.session);
    assert.equal(res.statusCode, 201);
    assert.equal(res.headers['cache-control'], 'no-store');
    const { activationPath, expiresAt } = res.json();
    const link = new URL(activationPath, origin);
    assert.equal(link.pathname, '/auth/activate');
    assert.equal(link.search, '');
    assert.ok(Date.parse(expiresAt) > Date.now());
    const token = link.hash.slice(1);
    assert.equal(db.prepare('SELECT token_hash FROM operator_invites WHERE email=?').get(email).token_hash, sha256(token));
    return token;
  }
  const account = fixtureAccount('invitee');
  const token = await invite(account.email);
  const activate = (key, extra = {}, sameOrigin) => post(activation, { token: key, displayName: account.displayName, password: account.password, ...extra }, undefined, sameOrigin);
  code(await activate(token, {}, false), 403, 'BAD_ORIGIN');
  code(await activate(token, { email: 'other@example.test' }), 400, 'INVALID_INPUT');
  code(await activate(token, { password: 'short' }), 400, 'WEAK_PASSWORD');
  const results = await Promise.all([activate(token), activate(token)]);
  assert.deepEqual(results.map((result) => result.statusCode).sort(), [201, 410]);
  assert.ok(results.every((result) => cookie(result) === undefined));
  const login = await postLogin(post, account, 'admin');
  assert.equal(login.statusCode, 200);
  assert.equal((await call(`${admin}/overview`, { session: cookie(login) })).statusCode, 200);
  code(await post(`${operators}/invite`, { email: account.email, confirmed: true }, root.session), 409, 'EMAIL_EXISTS');
  const expired = await invite('expired@example.test');
  db.prepare('UPDATE operator_invites SET expires_at=? WHERE token_hash=?').run(iso(Date.now() - 1000), sha256(expired));
  code(await activate(expired), 410, 'OPERATOR_INVITE_INVALID');
  const collision = fixtureAccount('collision');
  const pending = await invite(collision.email);
  const member = await register(collision);
  code(await activate(pending), 409, 'EMAIL_EXISTS');
  code(await activate(pending), 410, 'OPERATOR_INVITE_INVALID');
  code(await call(`${admin}/overview`, { session: member.session }), 403, 'OPERATOR_REQUIRED');
  assert.equal((await postLogin(post, collision, 'user')).statusCode, 200);
  const audit = JSON.stringify((await call(`${admin}/audit`, { session: root.session })).json());
  for (const secret of [token, expired, pending, account.password, sha256(token)]) assert.ok(!audit.includes(secret));
  assert.match(audit, /operator-activate/);
});
