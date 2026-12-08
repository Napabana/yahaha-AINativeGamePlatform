import { createHash, randomBytes } from 'node:crypto';
import { appendAudit } from './admin-console.js';
import { emptyBody, invalid, ApiError, iso, sha256, transaction } from './http.js';
import { configureProviders, providerNames, providerSubject } from './oauth-providers.js';

const prefix = '/api/v1/auth/oauth';
const lifetime = 300;
const random = () => randomBytes(32).toString('base64url');
const opaque = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
// The full state, including the mode prefix, is hashed and bound to the browser.
const adminPrefix = 'admin.';

export function registerOAuth(app, { db, appOrigin, origin, limit, currentUser, tokenHash, issueSession, setSession,
  createProviderUser, hasOperator, fixtures }) {
  const providers = configureProviders(process.env, fixtures);
  const identity = db.prepare('SELECT user_id FROM oauth_identities WHERE provider=? AND authority=? AND subject=?');
  const linked = db.prepare('SELECT provider FROM oauth_identities WHERE user_id=? ORDER BY provider');
  const ownIdentity = db.prepare('SELECT authority, subject FROM oauth_identities WHERE user_id=? AND provider=?');
  const bind = db.prepare('INSERT INTO oauth_identities VALUES (?, ?, ?, ?, ?)');
  const insert = db.prepare('INSERT INTO oauth_attempts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const prune = db.prepare('DELETE FROM oauth_attempts WHERE expires_at <= ?');
  const take = db.prepare(`DELETE FROM oauth_attempts WHERE state_hash=? AND browser_hash=? AND provider=?
    AND authority=? AND client_id=? RETURNING verifier, nonce, session_hash, expires_at`);

  app.get(`${prefix}/providers`, async (request) => {
    const user = currentUser(request);
    const connected = user ? linked.all(user.id).map(({ provider }) => provider) : [];
    return { providers: providerNames.map((name) => ({ name, available: Object.hasOwn(providers, name), linked: connected.includes(name) })) };
  });

  for (const name of providerNames) {
    const provider = providers[name];
    const route = `${prefix}/${name}`;
    const callback = `${route}/callback`;
    const redirectUri = `${appOrigin}${callback}`;
    const secure = appOrigin.startsWith('https:');
    const cookie = `${secure ? '__Host-' : ''}yh_oauth_${name}`;
    const attributes = `Path=${secure ? '/' : callback}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
    const writeBrowser = (reply, value, age) => reply.header('Set-Cookie', `${cookie}=${value}; Max-Age=${age}; ${attributes}`);
    const finish = (reply, result) => reply.redirect(`/auth?oauth=${result}`, 303);
    // Canonicalize Google's verified issuer aliases to the existing key. GitHub's
    // authority is fixed by the same configuration as its token and profile endpoints.
    const authority = provider?.issuers?.[0] ?? provider?.authorize;

    for (const mode of ['login', 'link']) {
      app.post(`${route}/${mode}`, { onRequest: origin, bodyLimit: 8192 }, async (request, reply) => {
        emptyBody(request);
        reply.header('Referrer-Policy', 'no-referrer');
        if (!provider) throw new ApiError(503, 'OAUTH_UNAVAILABLE', 'This sign-in provider is unavailable.');
        const admin = mode === 'login' && request.query.mode === 'admin';
        if (Object.keys(request.query).length && !(admin && Object.keys(request.query).length === 1)) throw invalid();
        limit(reply, 'oauth-start-ip', request.ip, 60, 600_000);
        const user = currentUser(request);
        if (mode === 'link' && !user) throw new ApiError(401, 'AUTH_REQUIRED', 'Sign in to continue.');
        if (mode === 'login' && user) throw new ApiError(409, 'OAUTH_ACTIVE_SESSION', 'Sign out before signing in.');
        const state = `${admin ? adminPrefix : ''}${random()}`;
        const browser = random();
        const verifier = random();
        const nonce = random();
        const now = Date.now();
        transaction(db, () => {
          prune.run(now);
          insert.run(sha256(state), sha256(browser), name, authority, provider.clientId, verifier, nonce,
            user ? tokenHash(request) : null, now + lifetime * 1000);
        });
        const authorize = new URL(provider.authorize);
        authorize.search = new URLSearchParams({ response_type: 'code', client_id: provider.clientId,
          redirect_uri: redirectUri, state, code_challenge: createHash('sha256').update(verifier).digest('base64url'),
          code_challenge_method: 'S256', ...(name === 'google' ? { scope: 'openid', nonce, prompt: 'select_account' } : {}) });
        writeBrowser(reply, browser, lifetime);
        return { authorizationUrl: authorize.href };
      });
    }

    app.get(callback, { exposeHeadRoute: false }, async (request, reply) => {
      reply.header('Referrer-Policy', 'no-referrer');
      if (!provider) return finish(reply, 'unavailable');
      const { state, code, error } = request.query;
      const admin = typeof state === 'string' && state.startsWith(adminPrefix);
      const cookies = (request.headers.cookie ?? '').split(';').map((part) => part.trim()).filter((part) => part.startsWith(`${cookie}=`));
      const browser = cookies.length === 1 ? cookies[0].slice(cookie.length + 1) : null;
      if (!opaque(admin ? state.slice(adminPrefix.length) : state) || !opaque(browser)) return finish(reply, 'failed');
      // Claim before awaiting the provider so concurrent callbacks can only exchange once.
      const attempt = take.get(sha256(state), sha256(browser), name, authority, provider.clientId);
      if (!attempt) return finish(reply, 'failed');
      writeBrowser(reply, '', 0);
      const validContext = () => attempt.expires_at > Date.now() &&
        (attempt.session_hash === null ? !currentUser(request) :
          tokenHash(request) === attempt.session_hash && Boolean(currentUser(request)));
      if (!validContext()) return finish(reply, 'failed');
      if (error === 'access_denied' && code === undefined) return finish(reply, 'denied');
      if (error !== undefined || typeof code !== 'string' || !code || code.length > 2048) return finish(reply, 'failed');
      let subject;
      try {
        subject = await providerSubject(name, provider, { code, verifier: attempt.verifier, nonce: attempt.nonce, redirectUri });
      } catch {
        return finish(reply, 'failed');
      }
      let result;
      try {
        result = transaction(db, () => {
          if (!validContext()) return { status: 'failed' };
          const existing = identity.get(name, authority, subject);
          if (attempt.session_hash !== null) {
            const { id } = currentUser(request);
            if (existing?.user_id === id) return { status: 'linked' };
            if (existing || ownIdentity.get(id, name)) return { status: 'conflict' };
            bind.run(name, authority, subject, id, iso());
            return { status: 'linked' };
          }
          let id = existing?.user_id;
          if (admin) {
            const allowed = id !== undefined && hasOperator(id);
            appendAudit(db, { actor: id ?? null, action: 'operator-sign-in', target: id ?? request.id,
              reason: 'Administrator sign-in', after: { provider: name, result: allowed ? 'ok' : 'ADMIN_SIGN_IN_DENIED' } });
            if (!allowed) return { status: 'admin-denied' };
          }
          if (!id) {
            id = createProviderUser(name === 'google' ? 'Google' : 'GitHub');
            bind.run(name, authority, subject, id, iso());
          }
          return { status: admin ? 'admin-signed-in' : 'signed-in', token: issueSession(request, { id }) };
        });
      } catch {
        return finish(reply, 'failed');
      }
      if (result.token) setSession(reply, result.token);
      return finish(reply, result.status);
    });
  }
}
