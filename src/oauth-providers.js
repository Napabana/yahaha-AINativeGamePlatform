import { OAuth2Client } from 'google-auth-library';

export const providerNames = ['google', 'github'];
const endpoints = {
  google: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    keys: 'https://www.googleapis.com/oauth2/v1/certs',
    issuers: ['https://accounts.google.com', 'accounts.google.com'],
  },
  github: {
    authorize: 'https://github.com/login/oauth/authorize',
    token: 'https://github.com/login/oauth/access_token',
    profile: 'https://api.github.com/user',
  },
};

export function configureProviders(env = process.env, fixtures = {}) {
  return Object.fromEntries(providerNames.flatMap((name) => {
    const prefix = name.toUpperCase();
    const clientId = env[`${prefix}_CLIENT_ID`]?.trim();
    const clientSecret = env[`${prefix}_CLIENT_SECRET`];
    let urls = endpoints[name];
    if (Object.hasOwn(fixtures, name)) {
      if (!process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'production') throw new Error('OAuth fixtures require the Node test runner');
      const fixture = fixtures[name];
      const url = new URL(fixture);
      if (url.origin !== fixture || url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname)) {
        throw new Error('OAuth fixture requires a literal loopback HTTP origin');
      }
      urls = { authorize: `${fixture}/authorize`, token: `${fixture}/token`,
        ...(name === 'google' ? { keys: `${fixture}/certs`, issuers: [fixture] } : { profile: `${fixture}/user` }) };
    }
    if (!clientId || !clientSecret?.trim()) return [];
    return [[name, { ...urls, clientId, clientSecret }]];
  }));
}

async function providerJson(url, { headers, ...options } = {}) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { Accept: 'application/json', ...headers } });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Provider request failed');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 128 * 1024) {
      await reader.cancel();
      throw new Error('Provider response too large');
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const verifier = new OAuth2Client();
export async function providerSubject(name, provider, { code, verifier: pkce, nonce, redirectUri }) {
  const token = await providerJson(provider.token, { method: 'POST', body: new URLSearchParams({
    grant_type: 'authorization_code', code, client_id: provider.clientId, client_secret: provider.clientSecret,
    redirect_uri: redirectUri, code_verifier: pkce,
  }) });
  if (token.error) throw new Error('Token exchange failed');
  if (name === 'github') {
    if (typeof token.access_token !== 'string' || !/^[A-Za-z0-9._~-]{1,4096}$/.test(token.access_token) ||
        String(token.token_type).toLowerCase() !== 'bearer') throw new Error('Invalid provider access token');
    const { id } = await providerJson(provider.profile, { headers: { Authorization: `Bearer ${token.access_token}` } });
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Invalid provider identity');
    return String(id);
  }
  const compact = token.id_token;
  if (typeof compact !== 'string' || compact.length > 16_384 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(compact)) {
    throw new Error('Invalid ID token');
  }
  const { alg, kid } = JSON.parse(Buffer.from(compact.split('.')[0], 'base64url').toString('utf8'));
  if (alg !== 'RS256' || typeof kid !== 'string' || !kid) throw new Error('Invalid ID token header');
  const keys = await providerJson(provider.keys);
  if (!Object.hasOwn(keys, kid) || typeof keys[kid] !== 'string') throw new Error('Unknown signing key');
  const ticket = await verifier.verifySignedJwtWithCertsAsync(compact, { [kid]: keys[kid] }, provider.clientId, provider.issuers);
  const claims = ticket.getPayload();
  if (claims.nonce !== nonce || typeof claims.sub !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(claims.sub) ||
      (claims.azp !== undefined && claims.azp !== provider.clientId) ||
      !Number.isSafeInteger(claims.exp) || claims.exp <= Date.now() / 1000 || !Number.isSafeInteger(claims.iat)) {
    throw new Error('Invalid ID token claims');
  }
  return claims.sub;
}
