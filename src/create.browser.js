import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import sharp from 'sharp';

const driver = process.env.G3_WEBDRIVER ?? 'http://127.0.0.1:9515';
const app = process.env.APP_ORIGIN ?? 'http://localhost:8080';
const root = resolve('.local/g3-browser');
const elementKey = 'element-6066-11e4-a52e-4f735466cecf';
await mkdir(root, { recursive: true });
const scratch = await mkdtemp(join(root, 'session-'));
let session;

async function webdriver(method, path, data) {
  const response = await fetch(`${driver}${path}`, {
    method, signal: AbortSignal.timeout(35_000), headers: { 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const { value } = await response.json();
  if (!response.ok) throw new Error(`WebDriver ${method} ${path}: ${value?.error ?? response.status}`);
  return value;
}
const send = (path, data) => webdriver('POST', `${session}${path}`, data);
const js = (script, ...args) => send('/execute/sync', { script, args });
const visible = (selector) => js('return !!document.querySelector(arguments[0])?.getClientRects().length;', selector);
const text = (selector) => js('return document.querySelector(arguments[0])?.textContent ?? "";', selector);
const navigate = (path) => send('/url', { url: `${app}${path}` });
const select = (selector) => send('/element', { using: 'css selector', value: selector });
async function click(selector) { return send(`/element/${(await select(selector))[elementKey]}/click`, {}); }
async function type(selector, text) { return send(`/element/${(await select(selector))[elementKey]}/value`, { text }); }
async function until(label, condition, ms = 12_000) {
  const deadline = Date.now() + ms;
  do {
    if (await condition()) { console.log(label); return; }
    await wait(300);
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${label}`);
}

try {
  const image = join(scratch, 'sprite.png');
  const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#33b588' } }).png().toBuffer();
  await writeFile(image, bytes);
  const args = ['--headless=new', '--disable-dev-shm-usage', `--user-data-dir=${join(scratch, 'profile')}`];
  if (process.env.G3_ISOLATED_GUEST_NO_CHROME_SANDBOX === '1') args.push('--no-sandbox');
  const options = { args };
  if (process.env.G3_CHROME_BINARY) options.binary = process.env.G3_CHROME_BINARY;
  const { sessionId } = await webdriver('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'chrome', 'goog:chromeOptions': options } } });
  session = `/session/${sessionId}`;
  await send('/window/rect', { width: 1280, height: 920 });
  await navigate('/create');
  await until('Anonymous Create redirects to Auth', () => visible('#login'));
  await click('[data-mode="register"]');
  await type('#register [name="displayName"]', 'Browser creator');
  await type('#register [name="email"]', `${randomUUID()}@example.test`);
  await type('#register [name="password"]', randomUUID());
  await click('#register [type="submit"]');
  await until('Creator account registered', () => visible('#create'));
  await click('#create');
  await until('Authenticated workspace loaded', async () => await text('#creator') === 'Browser creator');
  await type('#prompt', 'A violet garden. Collect two golden seeds to win. Use the uploaded green sprite for the player.');
  await type('#files', image);
  await until('Image uploaded through the UI', async () => (await text('#assets')).includes('Uploaded'));
  await type('#assets input', 'Player sprite');
  await click('#generate');
  await until('Task accepted', () => visible('#refresh'));
  await send('/refresh', {});
  await until('Task restored and game created', async () => {
    const status = await text('#task-status');
    if (/\((?:MODEL|TASK|QUEUE|WORKER|SPEC|STORE|BUNDLE)_[A-Z_]+\)/.test(status)) throw new Error(status);
    return visible('#preview');
  }, 335_000);
  assert.match(await text('#steps'), /Store game/);
  await click('#preview');
  await until('Isolated Runtime sent ready', async () => (await text('#preview-status')).includes('Preview running'), 25_000);
  assert.equal(await js('const frame=document.querySelector("iframe"); return frame.contentDocument===null && frame.getAttribute("sandbox")==="allow-scripts";'), true);
  await send('/frame', { id: await select('iframe') });
  assert.equal(await js('return document.querySelector("canvas").width > 0;'), true);
  await click('[data-move="ArrowRight"]');
  await send('/frame', { id: null });
  await click('#exit');
  assert.equal(await visible('iframe'), false);
  await send('/window/rect', { width: 390, height: 844 });
  assert.equal(await js('return document.documentElement.scrollWidth <= window.innerWidth;'), true);
  await click('#publish');
  await until('Explicit publication confirmed', async () => await text('#publish-status') === 'Published.');
  await navigate('/auth');
  await until('Session retained', () => visible('#logout'));
  await click('#logout');
  await until('Signed out', () => visible('#login'));
  await navigate('/create');
  await until('Protected Create rechecks session', () => visible('#login'));
} finally {
  try { if (session) await webdriver('DELETE', session); }
  finally { await rm(scratch, { recursive: true, force: true }); }
}
