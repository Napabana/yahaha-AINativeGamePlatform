import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { writeSync } from 'node:fs';
import { chromium, errors } from 'playwright';
import { uuid } from '../src/web/scene-contract.js';

const actionTimeout = 20_000;
const gameId = process.argv[2];
let substep = 'validate game ID';

function reportFailure(reason) {
  writeSync(2, `${JSON.stringify({ event: 'g4_browser_failed', substep, reason })}\n`);
}

async function verifyPublishedGame(page, origin) {
  const api = `/api/v1/games/${gameId}`;
  substep = 'verify anonymous published game metadata';
  const metaResponse = await page.request.get(api);
  assert.equal(metaResponse.status(), 200);
  const game = await metaResponse.json();
  assert.equal((await page.request.get('/api/v1/auth/me')).status(), 401);
  substep = 'find game in Home library';
  await page.goto('/');
  await page.getByRole('heading', { name: 'Game library' }).waitFor();
  const card = page.locator('article').filter({ has: page.locator(`a[href="${game.playUrl}"]`) });
  const more = page.getByRole('button', { name: 'Load more games' });
  for (;;) {
    await page.getByText(/^(?:[0-9]+ games? shown\.|No games have been published yet\.)$/).waitFor();
    if (await card.count() || !(await more.isVisible())) break;
    await more.click();
  }
  assert.equal(await card.count(), 1);
  substep = 'verify Home card metadata and cover';
  await card.getByRole('heading', { name: game.title, exact: true }).waitFor();
  assert.ok((await card.locator('.game-meta').textContent()).startsWith(`By ${game.author.displayName}`));
  await card.getByText(game.description, { exact: true }).waitFor();
  assert.equal(await card.locator('time').getAttribute('datetime'), game.publishedAt);
  assert.deepEqual(await card.locator('.game-tags li').allTextContents(), game.tags);
  const image = card.getByRole('img');
  await image.scrollIntoViewIfNeeded();
  await page.waitForFunction((cover) => [...document.images].some((img) => img.getAttribute('src') === cover && img.naturalWidth > 0), game.coverUrl);

  substep = 'open Play and verify load failure';
  const loaded = new Set();
  page.on('response', (response) => {
    const path = new URL(response.url()).pathname;
    if (response.ok() && path.startsWith(`${api}/`)) loaded.add(path);
  });
  await page.route(`**${api}/versions/*/bundle/scene.json`, (route) => route.fulfill({ status: 502, json: {
    error: { code: 'ARTIFACT_UNAVAILABLE', message: 'The stored game could not be loaded. Try again.' },
  } }), { times: 1 });
  await card.getByRole('link', { name: `Play ${game.title}`, exact: true }).click();
  const running = page.getByText('Game running.', { exact: true });
  const retry = page.getByRole('button', { name: 'Retry loading game' });
  await retry.waitFor();
  assert.equal(await page.locator('#play-screen iframe').count(), 0);
  substep = 'retry and verify published runtime files';
  await retry.click();
  await running.waitFor();
  assert.ok(loaded.has(`${api}/play`));
  assert.ok([...loaded].some((path) => path.endsWith('/bundle/manifest.json')));
  assert.ok([...loaded].some((path) => path.endsWith('/bundle/scene.json')));
  assert.ok([...loaded].some((path) => /\/bundle\/assets\/[a-f0-9-]{36}\.png$/.test(path)));
  substep = 'verify isolated canvas and uploaded sprite';
  const iframe = page.locator('#play-screen iframe');
  assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts');
  assert.notEqual(new URL(await iframe.getAttribute('src')).origin, origin);
  const canvas = page.frameLocator('#play-screen iframe').locator('canvas');
  assert.ok(await canvas.evaluate((board) => {
    const pixels = board.getContext('2d').getImageData(0, 0, board.width, board.height).data;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i] === 23 && pixels[i+1] === 194 && pixels[i+2] === 147 && pixels[i+3] === 255) return true;
    return false;
  }), 'The uploaded G3 PNG is rendered on the public canvas');
  substep = 'restart published game';
  await page.getByRole('button', { name: 'Restart game' }).click();
  await running.waitFor();
  substep = 'exit published game to Home';
  await page.frameLocator('#play-screen iframe').getByRole('button', { name: 'Exit game' }).click();
  await page.waitForURL('/');
  await page.getByRole('heading', { name: 'Game library' }).waitFor();
}

// Exercise the production Play page and runtime against fixed outcome payloads.
async function verifyOutcome(page, lose) {
  substep = lose ? 'load defeat fixture' : 'load victory fixture';
  const id = randomUUID();
  const versionId = randomUUID();
  const api = `/api/v1/games/${id}/play`;
  const base = `/api/v1/games/${id}/versions/${versionId}/bundle/`;
  const scene = { dslVersion: 1, grid: { width: 8, height: 8, walls: [] },
    player: { x: 0, y: 0, speed: 3, health: 1 },
    entities: [{ id: 'star', x: 1, y: 0, type: lose ? 'chaser' : 'collectible' }],
    rules: { win: lose ? { kind: 'survive' } : { kind: 'collect', target: 1 }, ...(lose ? { timeLimitSec: 10 } : {}) },
    palette: { background: '#121212', wall: '#bbbbbb', player: '#ffffff', accent: '#ffcc77' } };
  const sceneBytes = Buffer.from(JSON.stringify(scene));
  const title = lose ? 'Outcome fixture: defeat' : 'Outcome fixture: victory';
  const manifest = { gameId: id, versionId, schemaVersion: 1, runtime: 'canvas-2d-v1', entry: 'scene.json', cover: 'assets/cover.png', files: [
    { path: 'assets/cover.png', mimeType: 'image/png', size: 1, sha256: createHash('sha256').update('cover').digest('hex') },
    { path: 'scene.json', mimeType: 'application/json', size: sceneBytes.length, sha256: createHash('sha256').update(sceneBytes).digest('hex') },
  ] };
  await page.route(api, (route) => route.fulfill({ json: { gameId: id, versionId, title, bundleBaseUrl: base, manifestUrl: `${base}manifest.json` } }));
  await page.route(`${base}manifest.json`, (route) => route.fulfill({ json: manifest }));
  await page.route(`${base}scene.json`, (route) => route.fulfill({ body: sceneBytes,
    headers: { 'content-type': 'application/json', 'content-length': String(sceneBytes.length) } }));
  await page.goto(`/play/${id}`);
  if (lose) {
    substep = 'wait for runtime loss';
    await page.getByText('Game over.', { exact: true }).waitFor();
    return;
  }
  const running = page.getByText('Game running.', { exact: true });
  const won = page.getByText('You won!', { exact: true });
  await running.waitFor();
  const right = page.frameLocator('#play-screen iframe').getByRole('button', { name: 'Right', exact: true });
  substep = 'play and verify keyboard win';
  await right.press('ArrowRight', { delay: 180 });
  await won.waitFor();
  substep = 'restart victory fixture';
  await page.getByRole('button', { name: 'Restart game' }).click();
  await running.waitFor();
  substep = 'play and verify touch win';
  await right.scrollIntoViewIfNeeded();
  const box = await right.boundingBox();
  assert.ok(box);
  const touch = await page.context().newCDPSession(page);
  try {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
    await won.waitFor();
  } finally {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await touch.detach();
  }
  substep = 'exit victory fixture to Home';
  await page.getByRole('link', { name: 'Exit to library' }).click();
  await page.waitForURL('/');
}

let browser;
let deadline;
try {
  assert.ok(uuid.test(gameId));
  substep = 'configure browser origin';
  const origin = new URL(process.env.G4_BROWSER_ORIGIN ?? 'http://localhost:8080').origin;
  deadline = setTimeout(() => {
    reportFailure('Overall browser test deadline exceeded');
    process.exit(1);
  }, 180_000);
  substep = 'launch Chromium';
  browser = await chromium.launch({ timeout: actionTimeout });
  substep = 'open desktop browser context';
  const desktop = await browser.newPage({ baseURL: origin, viewport: { width: 1280, height: 900 } });
  desktop.setDefaultTimeout(actionTimeout);
  await verifyPublishedGame(desktop, origin);
  substep = 'open mobile browser context';
  const mobile = await browser.newPage({ baseURL: origin, viewport: { width: 390, height: 840 }, hasTouch: true, isMobile: true });
  mobile.setDefaultTimeout(actionTimeout);
  await verifyOutcome(mobile, false);
  await verifyOutcome(mobile, true);
  console.log(JSON.stringify({ gameId, verified: 'anonymous catalog, real remote bundle and sprite, retry, restart, keyboard, touch, win, loss and exit' }));
} catch (error) {
  const reason = error instanceof errors.TimeoutError ? 'Timed out' :
    error instanceof assert.AssertionError ? 'Assertion failed' : 'Browser test operation failed';
  reportFailure(reason);
  process.exitCode = 1;
} finally {
  substep = 'close Chromium';
  try {
    await browser?.close();
  } catch {
    reportFailure('Browser cleanup failed');
    process.exitCode = 1;
  } finally { clearTimeout(deadline); }
}
