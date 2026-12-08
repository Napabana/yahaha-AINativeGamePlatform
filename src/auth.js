import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { appendAudit } from './admin-console.js';
import { ApiError, emptyBody, fields, invalid, iso, sha256, transaction } from './http.js';
import { registerOAuth } from './oauth.js';

const derive = promisify(scrypt);
const options = { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 };
const sessionSeconds = 7 * 24 * 60 * 60;
const cookieName = 'yh_session';
const providerEmailSuffix = '@oauth.accounts.invalid';
const minute = 60_000;
const size = (value) => [...value].length;

function tokenHash(request) {
  const matches = (request.headers.cookie ?? '').split(';').map((part) => part.trim())
    .filter((part) => part.startsWith(`${cookieName}=`));
  if (matches.length !== 1) return null;
  const value = matches[0].slice(cookieName.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? sha256(value) : null;
}

export function normalizeEmail(value) {
  if (typeof value !== 'string') throw invalid('Enter a valid email address.');
  const email = value.trim().toLowerCase();
  const parts = email.split('@');
  if (email.endsWith(providerEmailSuffix) || email.length > 254 || parts.length !== 2 || parts[0].length > 64 ||
      !/^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/.test(parts[0]) ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(parts[1])) {
    throw invalid('Enter a valid email address.');
  }
  return email;
}

export function validateNewCredentials(password, displayName) {
  if (typeof password !== 'string' || typeof displayName !== 'string') throw invalid();
  if (size(password) < 12 || size(password) > 128) {
    throw new ApiError(400, 'WEAK_PASSWORD', 'Use 12 to 128 characters for your password.');
  }
  const name = displayName.trim();
  if (!name || size(name) > 32 || /[\u0000-\u001f\u007f]/.test(name)) throw invalid('Use 1 to 32 characters for your display name.');
  return name;
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await derive(password, salt, 64, options);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

export function registerAuth(app, { db, appOrigin, origin, limit, fixtures }) {
  const findUser = db.prepare('SELECT id, email, display_name AS displayName, password_hash FROM users WHERE email = ?');
  const insertUser = db.prepare('INSERT INTO users (id, email, display_name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)');
  const isOperator = db.prepare('SELECT 1 FROM operators WHERE user_id=?');
  const hasOperator = (id) => Boolean(isOperator.get(id));
  const findSession = db.prepare(`SELECT u.id, u.email, u.display_name AS displayName
    FROM sessions s JOIN users u ON s.user_id = u.id WHERE s.token_hash = ? AND s.expires_at > ?`);
  const addSession = db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)');
  const removeSession = db.prepare('DELETE FROM sessions WHERE token_hash = ?');
  const pruneSessions = db.prepare('DELETE FROM sessions WHERE expires_at <= ?');
  const attributes = `Path=/; HttpOnly; SameSite=Lax${appOrigin.startsWith('https:') ? '; Secure' : ''}`;
  const setCookie = (reply, value, age) => reply.header('Set-Cookie', `${cookieName}=${value}; Max-Age=${age}; ${attributes}`);
  const setSession = (reply, token) => setCookie(reply, token, sessionSeconds);
  const currentUser = (request) => findSession.get(tokenHash(request), iso());
  async function authenticated(request) {
    const user = currentUser(request);
    if (!user) throw new ApiError(401, 'AUTH_REQUIRED', 'Sign in to continue.');
    request.user = user;
  }
  app.decorateRequest('user', null);

  function issueSession(request, user) {
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    pruneSessions.run(iso(now));
    removeSession.run(tokenHash(request));
    addSession.run(sha256(token), user.id, iso(now + sessionSeconds * 1000));
    return token;
  }

  // Called within the OAuth write transaction. The schema requires an email
  // and password hash. Neither placeholder represents a usable credential.
  function createProviderUser(providerLabel) {
    const id = randomUUID();
    insertUser.run(id, `${id}${providerEmailSuffix}`, `${providerLabel} creator`, 'disabled', iso());
    return id;
  }

  app.post('/api/v1/auth/register', { onRequest: origin, bodyLimit: 8192 }, async (request, reply) => {
    fields(request.body, ['email', 'password', 'displayName']);
    const { password, displayName } = request.body;
    const email = normalizeEmail(request.body.email);
    const name = validateNewCredentials(password, displayName);
    limit(reply, 'register-ip', request.ip, 30, 10 * minute);
    const passwordHash = await hashPassword(password);
    const user = { id: randomUUID(), email, displayName: name };
    const token = transaction(db, () => {
      if (findUser.get(email)) throw new ApiError(409, 'EMAIL_EXISTS', 'This email is already registered.');
      insertUser.run(user.id, email, name, passwordHash, iso());
      return issueSession(request, user);
    });
    setSession(reply, token);
    return reply.code(201).send({ user });
  });

  app.post('/api/v1/auth/login', { onRequest: origin, bodyLimit: 8192 }, async (request, reply) => {
    const explicitMode = Object.hasOwn(request.body ?? {}, 'mode');
    fields(request.body, explicitMode ? ['email', 'password', 'mode'] : ['email', 'password']);
    const email = normalizeEmail(request.body.email);
    const { password, mode = 'user' } = request.body;
    if (typeof password !== 'string' || !['user', 'admin'].includes(mode)) throw invalid();
    limit(reply, 'login-ip', request.ip, 60, 10 * minute);
    limit(reply, 'login-email', email, 8, 10 * minute);
    const record = findUser.get(email);
    const persisted = /^[a-f0-9]{32}:[a-f0-9]{128}$/.test(record?.password_hash ?? '');
    const [salt, expected] = persisted ? record.password_hash.split(':').map((hex) => Buffer.from(hex, 'hex')) :
      [Buffer.alloc(16), Buffer.alloc(64)];
    const plausibleLength = size(password) >= 12 && size(password) <= 128;
    const actual = await derive(plausibleLength ? password : '', salt, 64, options);
    const matches = timingSafeEqual(actual, expected);
    const audit = (result, actor = null) => appendAudit(db, {
      actor, action: 'operator-sign-in', target: record?.id ?? request.id,
      reason: 'Administrator sign-in', after: { result },
    });
    if (!matches || !persisted || !plausibleLength) {
      if (mode === 'admin') audit('INVALID_CREDENTIALS');
      throw new ApiError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
    }
    const { id, displayName } = record;
    const user = { id, email, displayName };
    const { token, operator } = transaction(db, () => {
      const operator = hasOperator(id);
      if (mode === 'admin') {
        audit(operator ? 'ok' : 'ADMIN_SIGN_IN_DENIED', id);
        if (!operator) return { operator };
      }
      return { token: issueSession(request, user), operator };
    });
    if (!token) throw new ApiError(403, 'ADMIN_SIGN_IN_DENIED', 'This account has no administrator access. Choose Regular user to sign in.');
    setSession(reply, token);
    return { user, ...(explicitMode && { operator }), ...(mode === 'admin' && { redirectTo: '/admin' }) };
  });

  app.get('/api/v1/auth/me', { onRequest: authenticated }, async (request) => ({
    user: request.user,
    ...(request.query.access === '1' && { operator: hasOperator(request.user.id) }),
  }));
  app.post('/api/v1/auth/logout', { onRequest: origin, bodyLimit: 8192 }, async (request, reply) => {
    emptyBody(request);
    removeSession.run(tokenHash(request));
    setCookie(reply, '', 0);
    return reply.code(204).send();
  });
  registerOAuth(app, { db, appOrigin, origin, limit, currentUser, tokenHash, issueSession, setSession,
    createProviderUser, hasOperator, fixtures });
  return { currentUser, authenticated };
}
