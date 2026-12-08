import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const server = createServer((request, response) => {
  const requestId = randomUUID();
  const live = request.method === 'GET' && request.url === '/health/live';
  response.writeHead(live ? 200 : 404, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Request-Id': requestId,
  });
  response.end(JSON.stringify(live ? { status: 'ok' } : {
    error: { code: 'NOT_FOUND', message: 'Resource not found.', requestId },
  }));
});

server.on('error', () => {
  console.error(JSON.stringify({ service: 'runtime', event: 'http_failed' }));
  process.exitCode = 1;
});
server.listen(8081, '0.0.0.0', () => {
  console.log(JSON.stringify({ service: 'runtime', event: 'listening', port: 8081 }));
});
const shutdown = () => server.close();
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
