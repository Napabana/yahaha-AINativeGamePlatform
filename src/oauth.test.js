import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createApp } from './app.js';
import { loadMigrations, migrate, openDatabase } from './db.js';
import { configureProviders } from './oauth-providers.js';
import { iso, sha256 } from './http.js';

const origin = 'https://localhost:8080';
const auth = '/api/v1/auth';
const oauth = `${auth}/oauth`;
const email = 'alpha@example.test';
const password = 'fixture only password';
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const wrongKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const cookies = (response) => [response.headers['set-cookie'] ?? []].flat();
const cookie = (response, name) => cookies(response).find((part) => part.startsWith(`${name}=`))?.split(';')[0];

async function fixture(t, enabled = true) {
  const clients = { google: 'fixture-google', github: 'fixture-github' };
  const secret = randomUUID();
  const settings = { GOOGLE_CLIENT_ID: clients.google, GOOGLE_CLIENT_SECRET: secret,
    GITHUB_CLIENT_ID: clients.github, GITHUB_CLIENT_SECRET: secret, NODE_ENV: 'test' };
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    if (enabled || key === 'NODE_ENV') process.env[key] = value;
    else if (key.endsWith('_CLIENT_ID')) process.env[key] = value;
    else delete process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const codes = new Map();
  const accesses = new Map();
  let exchanges = 0;
  let issuer;
  const server = createServer(async (req, res) => {
    const send = (status, value) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    try {
      if (req.url === '/certs') return send(200, { fixture: publicKey.export({ type: 'spki', format: 'pem' }) });
      if (req.url === '/user') {
        const profile = accesses.get(req.headers.authorization);
        return profile ? send(200, profile) : send(401, {});
      }
      if (req.url !== '/token' || req.method !== 'POST') return send(404, {});
      exchanges++;
      let body = '';
      for await (const chunk of req) body += chunk;
      const params = new URLSearchParams(body);
      const code = params.get('code');
      const entry = codes.get(code);
      codes.delete(code);
      const challenge = createHash('sha256').update(params.get('code_verifier') ?? '').digest('base64url');
      if (!entry || params.get('grant_type') !== 'authorization_code' || params.get('client_secret') !== secret ||
          params.get('client_id') !== clients[entry.name] || params.get('redirect_uri') !== entry.url.searchParams.get('redirect_uri') ||
          challenge !== entry.url.searchParams.get('code_challenge')) return send(400, { error: 'invalid_grant' });
      if (entry.beforeToken) await entry.beforeToken();
      if (entry.name === 'github') {
        const access = randomUUID();
        accesses.set(`Bearer ${access}`, { id: Number(entry.subject), email, login: 'display-only', ...entry.profile });
        return send(200, { access_token: access, token_type: 'bearer' });
      }
      const now = Math.floor(Date.now() / 1000);
      const claims = { iss: issuer, aud: clients.google, sub: entry.subject, email, email_verified: true,
        nonce: entry.url.searchParams.get('nonce'), iat: now, exp: now + 300, ...entry.claims };
      const unsigned = `${b64({ kid: 'fixture', alg: 'RS256' })}.${b64(claims)}`;
      const signature = sign('RSA-SHA256', Buffer.from(unsigned), entry.badSignature ? wrongKey : privateKey);
      return send(200, { id_token: `${unsigned}.${signature.toString('base64url')}` });
    } catch {
      return send(500, {});
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  issuer = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const originalFetch = globalThis.fetch;
  const unexpected = [];
  t.after(() => assert.deepEqual(unexpected, []));
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const destination = new URL(url);
    if (destination.origin !== issuer) {
      unexpected.push(destination.origin);
      throw new Error('Fixture allows only its loopback origin');
    }
    return originalFetch(url, { ...options, redirect: 'error' });
  });

  const db = openDatabase(':memory:');
  migrate(db);
  const app = createApp({ db, storage: {}, appOrigin: origin, runtimeOrigin: 'http://127.0.0.1:8081',
    oauthFixtures: enabled ? { google: issuer, github: issuer } : undefined, closeDependencies: () => db.close() });
  t.after(() => app.close());
  const call = (url, options = {}) => app.inject({ url, method: options.method ?? 'GET', payload: options.payload,
    headers: { host: new URL(origin).host, origin, cookie: options.cookie ?? '', ...options.headers } });
  async function register(address) {
    const response = await call(`${auth}/register`, { method: 'POST', payload: { email: address, password, displayName: 'Creator' } });
    assert.equal(response.statusCode, 201, response.body);
    return { id: response.json().user.id, session: cookie(response, 'yh_session') };
  }
  async function start(name, mode = 'login', session, data = {}) {
    const path = mode === 'admin' ? 'login?mode=admin' : mode;
    const response = await call(`${oauth}/${name}/${path}`, { method: 'POST', cookie: session });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers['cache-control'], 'no-store');
    const url = new URL(response.json().authorizationUrl);
    assert.equal(url.origin, issuer);
    assert.equal(url.pathname, '/authorize');
    assert.equal(url.searchParams.get('client_id'), clients[name]);
    assert.equal(url.searchParams.get('response_type'), 'code');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.match(url.searchParams.get('code_challenge'), /^[\w-]{43}$/);
    const callback = `${oauth}/${name}/callback`;
    assert.equal(url.searchParams.get('redirect_uri'), `${origin}${callback}`);
    if (name === 'google') assert.match(url.searchParams.get('nonce'), /^[\w-]{43}$/);
    const state = url.searchParams.get('state');
    assert.match(state, mode === 'admin' ? /^admin\.[\w-]{43}$/ : /^[\w-]{43}$/);
    const code = randomUUID();
    codes.set(code, { name, url, subject: name === 'google' ? 'google-sub' : '42', ...data });
    const browser = cookie(response, `__Host-yh_oauth_${name}`);
    assert.ok(browser);
    assert.match(cookies(response)[0], /Path=\/; HttpOnly; SameSite=Lax; Secure/);
    return { state, code, browser, callback, complete: ({ params = { state, code }, browserCookie = browser, sessionCookie = session } = {}) =>
      call(`${callback}?${new URLSearchParams(params)}`, { cookie: [browserCookie, sessionCookie].filter(Boolean).join('; ') }) };
  }
  return { db, call, register, start, countExchanges: () => exchanges };
}

function result(response, expected) {
  assert.equal(response.statusCode, 303, response.body);
  assert.equal(response.headers.location, `/auth?oauth=${expected}`);
  assert.equal(response.headers['referrer-policy'], 'no-referrer');
  assert.equal(response.headers['cache-control'], 'no-store');
  const session = cookie(response, 'yh_session');
  if (['signed-in', 'admin-signed-in'].includes(expected)) assert.ok(session);
  else assert.equal(session, undefined);
  return session;
}

const count = (db, table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
const noEmail = { claims: { email: undefined, email_verified: undefined }, profile: { email: undefined } };
for (const provider of ['google', 'github']) {
  test(`${provider}: first login ignores even a matching operator email and preserves account ownership`, async (t) => {
    const { db, call, register, start } = await fixture(t);
    const operator = await register(email);
    db.prepare('INSERT INTO operators VALUES (?,?)').run(operator.id, iso());
    const original = db.prepare('SELECT * FROM users WHERE id=?').get(operator.id);
    const taskId = randomUUID();
    db.prepare(`INSERT INTO generation_tasks(id,owner_id,prompt,status,created_at,updated_at)
      VALUES (?,?,?,'pending',?,?)`).run(taskId, operator.id, 'Private game fixture', iso(), iso());
    const admin = await start(provider, 'admin');
    result(await admin.complete({ params: { state: admin.state.slice('admin.'.length), code: admin.code } }), 'failed');
    result(await admin.complete(), 'admin-denied');
    assert.equal(count(db, 'users'), 1);
    assert.equal(count(db, 'sessions'), 1);

    const session = result(await (await start(provider)).complete(), 'signed-in');
    const { user, operator: access } = (await call(`${auth}/me?access=1`, { cookie: session })).json();
    assert.notEqual(user.id, operator.id);
    assert.equal(user.email, `${user.id}@oauth.accounts.invalid`);
    assert.equal(access, false);
    assert.equal(db.prepare('SELECT password_hash FROM users WHERE id=?').get(user.id).password_hash, 'disabled');
    for (const action of ['login', 'register']) {
      const payload = { email: user.email, password, ...(action === 'register' && { displayName: 'Local credentials' }) };
      assert.equal((await call(`${auth}/${action}`, { method: 'POST', payload })).statusCode, 400);
    }
    const repeated = result(await (await start(provider, 'login', undefined, noEmail)).complete(), 'signed-in');
    assert.equal((await call(`${auth}/me`, { cookie: repeated })).json().user.id, user.id);
    result(await (await start(provider, 'admin')).complete(), 'admin-denied');
    result(await (await start(provider, 'link', operator.session)).complete(), 'conflict');
    assert.equal((await call('/create', { cookie: session })).statusCode, 200);
    assert.equal((await call('/admin', { cookie: session })).statusCode, 403);
    const preview = `/create/tasks/${taskId}/preview`;
    assert.equal((await call(preview, { cookie: session })).statusCode, 404);
    assert.equal((await call(preview, { cookie: operator.session })).statusCode, 200);
    assert.equal(db.prepare('SELECT owner_id FROM generation_tasks WHERE id=?').get(taskId).owner_id, operator.id);
    assert.deepEqual(db.prepare('SELECT * FROM users WHERE id=?').get(operator.id), original);
    assert.equal(db.prepare('SELECT user_id FROM operators').get().user_id, operator.id);
    assert.equal(db.prepare('SELECT user_id FROM oauth_identities').get().user_id, user.id);
    assert.equal(count(db, 'users'), 2);

    const emailLogin = await call(`${auth}/login`, { method: 'POST', payload: { email, password, mode: 'admin' } });
    assert.equal(emailLogin.json().user.id, operator.id);
    assert.equal(emailLogin.json().redirectTo, '/admin');
  });

  test(`${provider}: simultaneous first logins and replay create one account without provider email`, async (t) => {
    const { db, call, start, countExchanges } = await fixture(t);
    const first = await start(provider, 'login', undefined, noEmail);
    const second = await start(provider, 'login', undefined, noEmail);
    const callbacks = await Promise.all([first.complete(), second.complete(), first.complete()]);
    const sessions = [];
    for (const response of callbacks) {
      if (response.headers.location === '/auth?oauth=signed-in') {
        sessions.push(result(response, 'signed-in'));
        assert.ok(cookie(response, `__Host-yh_oauth_${provider}`));
      } else result(response, 'failed');
    }
    assert.equal(new Set(sessions).size, 2);
    assert.equal(countExchanges(), 2);
    assert.equal(count(db, 'users'), 1);
    assert.equal(count(db, 'oauth_identities'), 1);
    assert.equal(count(db, 'sessions'), 2);
    assert.equal(count(db, 'operators'), 0);
    const id = db.prepare('SELECT id FROM users').get().id;
    for (const session of sessions) assert.equal((await call(`${auth}/me`, { cookie: session })).json().user.id, id);
  });

  test(`${provider}: a failed session insert rolls back new user and identity`, async (t) => {
    const { db, start } = await fixture(t);
    db.exec("CREATE TRIGGER reject_session BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;");
    const flow = await start(provider);
    result(await flow.complete(), 'failed');
    for (const table of ['users', 'sessions', 'oauth_identities']) assert.equal(count(db, table), 0);
    db.exec('DROP TRIGGER reject_session');
    result(await flow.complete(), 'failed');
    result(await (await start(provider)).complete(), 'signed-in');
    for (const table of ['users', 'sessions', 'oauth_identities']) assert.equal(count(db, table), 1);
  });

  test(`${provider}: explicitly linked account owns identity and retains live operator checks`, async (t) => {
    const { db, call, register, start } = await fixture(t);
    const alpha = await register(email);
    const beta = await register('beta@example.test');
    assert.equal((await call(`${oauth}/${provider}/link`, { method: 'POST' })).statusCode, 401);
    assert.equal((await call(`${oauth}/${provider}/login`, { method: 'POST', cookie: alpha.session })).statusCode, 409);
    assert.equal((await call(`${oauth}/${provider}/link`, { method: 'POST', cookie: alpha.session,
      headers: { origin: 'https://other.example.test' } })).statusCode, 403);
    const pending = await start(provider, 'link', alpha.session);
    result(await pending.complete({ sessionCookie: beta.session }), 'failed');
    result(await (await start(provider, 'link', alpha.session)).complete(), 'linked');
    result(await (await start(provider, 'link', alpha.session)).complete(), 'linked');
    const status = await call(`${oauth}/providers`, { cookie: alpha.session });
    assert.deepEqual(status.json().providers.find(({ name }) => name === provider), { name: provider, available: true, linked: true });
    result(await (await start(provider, 'link', beta.session)).complete(), 'conflict');
    result(await (await start(provider, 'link', alpha.session, { subject: '99' })).complete(), 'conflict');
    result(await (await start(provider, 'admin')).complete(), 'admin-denied');
    db.prepare('INSERT INTO operators VALUES (?,?)').run(alpha.id, iso());
    const session = result(await (await start(provider, 'admin')).complete(), 'admin-signed-in');
    assert.notEqual(session, alpha.session);
    const me = (await call(`${auth}/me?access=1`, { cookie: session })).json();
    assert.equal(me.operator, true);
    assert.equal(me.user.id, alpha.id);
    assert.equal(me.user.email, email);
    assert.equal((await call('/admin', { cookie: session })).statusCode, 200);
    const revoking = await start(provider, 'admin', undefined, { beforeToken: () => {
      db.prepare('DELETE FROM operators WHERE user_id=?').run(alpha.id);
    } });
    result(await revoking.complete(), 'admin-denied');
    assert.equal((await call('/admin', { cookie: session })).statusCode, 403);
    assert.equal((await call(`${auth}/logout`, { method: 'POST', cookie: session })).statusCode, 204);
    assert.equal((await call(`${auth}/me`, { cookie: session })).statusCode, 401);
    const expired = result(await (await start(provider)).complete(), 'signed-in');
    db.prepare('UPDATE sessions SET expires_at=? WHERE token_hash=?').run(iso(0), sha256(expired.split('=')[1]));
    assert.equal((await call(`${auth}/me`, { cookie: expired })).statusCode, 401);
    const emailLogin = await call(`${auth}/login`, { method: 'POST', payload: { email, password } });
    assert.equal(emailLogin.json().user.id, alpha.id);
    assert.equal(db.prepare('SELECT user_id FROM oauth_identities').get().user_id, alpha.id);
    assert.equal(count(db, 'users'), 2);
  });

  test(`${provider}: state, PKCE, denial, expiry and session revocation during callback`, async (t) => {
    const { db, call, register, start, countExchanges } = await fixture(t);
    const flow = await start(provider);
    result(await flow.complete({ params: { state: 'x'.repeat(43), code: flow.code } }), 'failed');
    result(await flow.complete({ params: { state: [flow.state, flow.state].join(','), code: flow.code } }), 'failed');
    result(await flow.complete({ browserCookie: '' }), 'failed');
    result(await flow.complete({ browserCookie: `${flow.browser}; ${flow.browser}` }), 'failed');
    result(await flow.complete({ params: { state: flow.state, error: 'access_denied', error_description: 'private fixture text' } }), 'denied');
    result(await flow.complete(), 'failed');
    const stale = await start(provider);
    db.prepare('UPDATE oauth_attempts SET expires_at=0 WHERE state_hash=?').run(sha256(stale.state));
    result(await stale.complete(), 'failed');
    assert.equal(countExchanges(), 0);
    const pkce = await start(provider);
    db.prepare('UPDATE oauth_attempts SET verifier=? WHERE state_hash=?').run('x'.repeat(43), sha256(pkce.state));
    result(await pkce.complete(), 'failed');
    assert.equal(countExchanges(), 1);
    assert.equal(count(db, 'users'), 0);
    const user = await register(email);
    const linking = await start(provider, 'link', user.session, { beforeToken: async () => {
      assert.equal((await call(`${auth}/logout`, { method: 'POST', cookie: user.session })).statusCode, 204);
    } });
    result(await linking.complete(), 'failed');
    assert.equal(countExchanges(), 2);
    assert.equal(count(db, 'oauth_identities'), 0);
  });
}

test('Google rejects invalid signature, audience, issuer, nonce and expiry before signup', async (t) => {
  const { db, start } = await fixture(t);
  for (const data of [{ badSignature: true }, { claims: { aud: 'wrong' } }, { claims: { iss: 'https://other.example.test' } },
    { claims: { nonce: 'wrong' } }, { claims: { nonce: undefined } }, { claims: { exp: 1 } }, { claims: { azp: 'wrong' } }]) {
    result(await (await start('google', 'login', undefined, data)).complete(), 'failed');
  }
  assert.equal(count(db, 'users'), 0);
  assert.equal(count(db, 'oauth_identities'), 0);
});

test('OAuth configuration fails closed and only admits loopback fixtures in tests', async (t) => {
  const { call, countExchanges } = await fixture(t, false);
  assert.deepEqual((await call(`${oauth}/providers`)).json().providers, [
    { name: 'google', available: false, linked: false }, { name: 'github', available: false, linked: false },
  ]);
  for (const provider of ['google', 'github']) {
    assert.equal((await call(`${oauth}/${provider}/login`, { method: 'POST' })).json().error.code, 'OAUTH_UNAVAILABLE');
    result(await call(`${oauth}/${provider}/callback`), 'unavailable');
  }
  assert.equal(countExchanges(), 0);
  assert.throws(() => configureProviders({}, { google: 'http://fixture.example.test' }), /loopback/);
  process.env.NODE_ENV = 'production';
  assert.throws(() => configureProviders({}, { google: 'http://127.0.0.1:1234' }), /test runner/);
  assert.equal(configureProviders({ GOOGLE_CLIENT_ID: 'demo', GOOGLE_CLIENT_SECRET: 'fixture',
    GOOGLE_ISSUER: 'http://127.0.0.1:1234' }).google.issuers[0], 'https://accounts.google.com');
});

test('OAuth migration preserves an existing email account and session', () => {
  const db = openDatabase(':memory:');
  try {
    const migrations = loadMigrations();
    const index = migrations.findIndex(({ name }) => name.endsWith('-oauth-identities.sql'));
    assert.ok(index > 0);
    migrate(db, migrations.slice(0, index));
    db.prepare('INSERT INTO users VALUES (?,?,?,?,?)').run('existing', email, 'Existing', 'placeholder', iso());
    db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('stored-hash', 'existing', iso(Date.now() + 60_000));
    migrate(db, migrations);
    assert.equal(db.prepare('SELECT user_id FROM sessions WHERE token_hash=?').get('stored-hash').user_id, 'existing');
    assert.equal(count(db, 'oauth_identities'), 0);
  } finally {
    db.close();
  }
});
