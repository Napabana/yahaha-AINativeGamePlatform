import { readFileSync } from 'node:fs';

const resources = [
  ['/auth', 'auth.html', 'text/html; charset=utf-8'],
  ['/auth.css', 'auth.css', 'text/css; charset=utf-8'],
  ['/auth-client.js', 'auth-client.js', 'text/javascript; charset=utf-8'],
].map(([path, file, type]) => ({ path, type, bytes: readFileSync(new URL(`./web/${file}`, import.meta.url)) }));

export function registerWeb(app, { runtimeOrigin, currentUser }) {
  const send = (reply, { bytes, type }) => reply
    .header('Content-Security-Policy', `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src ${runtimeOrigin}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`)
    .header('Referrer-Policy', 'no-referrer')
    .header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
    .type(type).send(bytes);
  for (const resource of resources) app.get(resource.path, async (_request, reply) => send(reply, resource));
  app.get('/', async (_request, reply) => reply.redirect('/auth'));
  app.get('/create', async (request, reply) => currentUser(request)
    ? send(reply, resources[0])
    : reply.redirect('/auth'));
}
