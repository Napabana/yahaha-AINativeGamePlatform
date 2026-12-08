import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const bridge = readFileSync(new URL('./web/v2-frame.js', import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
const hash = (text) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const style = `
:root { color-scheme:light; color:#251b36; background:#f5f3fb; font:16px system-ui,sans-serif; }
:root[data-theme=dark] { color-scheme:dark; color:#f9f5ff; background:#13101c; }
body { margin:0; text-align:center; height:100vh; height:100dvh; display:grid; grid-template-rows:minmax(5rem,1fr) auto; }
.screen { display:grid; place-items:center; min-width:0; min-height:0; container-type:size; }
canvas { display:block; width:100%; height:100%; object-fit:contain; touch-action:none; }
@supports (width:1cqb) {
  canvas { width:min(100cqi, calc(100cqb * 16 / 9)); height:auto; aspect-ratio:16 / 9; }
}
nav { display:flex; flex-wrap:wrap; gap:.35rem; justify-content:center; padding:.35rem; }
#controls { display:contents; }
button { font:inherit; min-width:44px; min-height:44px; padding:.3rem .55rem; touch-action:none; }
button:focus-visible, canvas:focus-visible { outline:3px solid #ad72ef; outline-offset:-3px; }
@media (orientation:landscape) and (max-height:26rem) and (min-width:34rem) {
  body:not(:has([data-manual-capture])) { grid-template-columns:minmax(0,1fr) clamp(8rem,24vw,12rem); grid-template-rows:minmax(0,1fr); }
  body:not(:has([data-manual-capture])) nav { align-content:center; align-content:safe center; overflow:auto; }
}
body:has([data-manual-capture]) { display:block; height:auto; }
.screen:has([data-manual-capture]) { display:block; container-type:normal; }
canvas[data-manual-capture] { width:min(100%,640px); height:auto; margin:auto; }
canvas[data-manual-capture]:focus-visible { outline-offset:1px; }
`;
export function v2Document(parentOrigin) {
  if (!/^https?:\/\//.test(parentOrigin) || new URL(parentOrigin).origin !== parentOrigin) throw new Error('Invalid runtime parent origin');
  const script = `const allowedParent=${JSON.stringify(parentOrigin)};\n${bridge}`;
  // The classic worker inherits this policy. Its in-memory ES modules use data URLs,
  // which do not require a CORS fetch from an opaque blob origin.
  const policy = `default-src 'none'; script-src ${hash(script)} data:; worker-src blob:; style-src ${hash(style)}; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`;
  const csp = `${policy}; frame-ancestors ${parentOrigin}`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Yahaha game</title><style>${style}</style></head><body><div class="screen"><canvas width="640" height="360" tabindex="0" aria-label="Game screen"></canvas></div><nav><button id="play" type="button" disabled>Start</button><span id="controls"></span><button id="pause" type="button" disabled>Pause</button><button id="exit" type="button">Exit</button></nav><script>${script}</script></body></html>`;
  return { html, csp };
}
