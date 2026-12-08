import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { v2Document } from './v2-document.js';

const appOrigin = process.env.APP_ORIGIN ?? 'http://localhost:8080';
if (new URL(appOrigin).origin !== appOrigin || !/^https?:\/\//.test(appOrigin)) throw new Error('Invalid APP_ORIGIN');
const read = (file) => readFileSync(new URL(`./web/${file}`, import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
const bootstrap = `
  function applyAppearance(language, theme) {
    if (!['en', 'zh-CN'].includes(language) || !['light', 'dark'].includes(theme)) return false;
    document.documentElement.lang = language;
    document.documentElement.dataset.theme = theme;
    return true;
  }
  // The fragment is only a first-paint hint. Live preferences use the verified parent port.
  const [initialLanguage, initialTheme] = location.hash.slice(1).split('/');
  if (!applyAppearance(initialLanguage, initialTheme)) {
    applyAppearance('en', matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  }
`;
const playerChrome = `
window.addEventListener('keydown', (event) => {
  if (event.code === 'Escape' && port) notify('dismiss_expanded');
});
`;
const script = `(function () {\nconst parentOrigin=${JSON.stringify(appOrigin)};\n${read('scene-contract.js').replace(/^export /gm, '')}\n${read('game-runtime.js')}\n${playerChrome}\n})();`;
const style = `
  html {
    color-scheme: light;
    font-family: system-ui, sans-serif;
    --base: #f5f3fb;
    --text: #251b36;
    --button: #fff;
    --line: #756986;
    --focus: #6c2f9b;
    background: var(--base);
    color: var(--text);
  }
  html[data-theme="dark"] {
    color-scheme: dark;
    --base: #13101c;
    --text: #f9f5ff;
    --button: #292239;
    --line: #9f92b4;
    --focus: #e0aaff;
  }
  body { box-sizing:border-box; margin:0; padding:.35rem; height:100dvh; display:grid; grid-template-rows:auto minmax(4rem,1fr) auto; gap:.35rem; text-align:center; }
  .screen { display:grid; place-items:center; min-width:0; min-height:0; }
  canvas { display:block; width:100%; height:100%; min-height:0; object-fit:contain; }
  p { margin: 0; }
  .controls { display: flex; flex-wrap: wrap; justify-content: center; gap: .3rem; }
  button {
    min-width: 44px;
    min-height: 44px;
    padding: .25rem .6rem;
    border: 1px solid var(--line);
    border-radius: .4rem;
    font: inherit;
    color: var(--text);
    background: var(--button);
    cursor: pointer;
  }
  [data-move] { touch-action: none; }
  button:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; }
`;
const hash = (text) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Game runtime</title><script>${bootstrap}</script><style>${style}</style></head><body><p id="hud" aria-live="polite">Loading game…</p><div class="screen"><canvas aria-label="Game board"></canvas></div><div class="controls" role="group" aria-label="Game controls"><button type="button" data-move="ArrowLeft" aria-label="Left">←</button><button type="button" data-move="ArrowUp" aria-label="Up">↑</button><button type="button" data-move="ArrowDown" aria-label="Down">↓</button><button type="button" data-move="ArrowRight" aria-label="Right">→</button><button type="button" id="exit">Exit game</button></div><script>${script}</script></body></html>`;
const csp = `default-src 'none'; script-src ${hash(script)} ${hash(bootstrap)}; style-src ${hash(style)}; img-src blob:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${appOrigin}`;
const v2 = v2Document(appOrigin);
const server = createServer((request, response) => {
  const requestId = randomUUID();
  const live = request.method === 'GET' && request.url === '/health/live';
  const game = request.method === 'GET' && (request.url === '/v1/' ? { html, csp } : request.url === '/v2/' ? v2 : null);
  response.writeHead(live || game ? 200 : 404, {
    'Content-Type': game ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
    'Content-Security-Policy': game ? game.csp : "default-src 'none'; frame-ancestors 'none'",
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', 'X-Request-Id': requestId,
  });
  response.end(game ? game.html : JSON.stringify(live ? { status: 'ok' } : {
    error: { code: 'NOT_FOUND', message: 'Resource not found.', requestId },
  }));
});
server.on('error', () => {
  console.error(JSON.stringify({ service: 'runtime', event: 'http_failed' }));
  process.exitCode = 1;
});
server.listen(8081, '0.0.0.0', () => console.log(JSON.stringify({ service: 'runtime', event: 'listening', port: 8081 })));
process.once('SIGTERM', () => server.close());
process.once('SIGINT', () => server.close());
