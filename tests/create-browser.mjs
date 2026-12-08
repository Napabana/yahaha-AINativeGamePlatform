import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import sharp from 'sharp';

const origin = process.env.G3_BROWSER_ORIGIN ?? 'http://localhost:8080';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ baseURL: origin, viewport: { width: 390, height: 840 } });
  const rgb = [23, 194, 147];
  const image = await sharp({ create: { width: 16, height: 16, channels: 3,
    background: { r: rgb[0], g: rgb[1], b: rgb[2] } } }).png().toBuffer();
  await page.goto(new URL('/auth', origin).href);
  await page.getByRole('button', { name: 'Create an account' }).click();
  const registration = page.locator('#register');
  await registration.getByLabel('Display name').fill('Canvas fixture');
  await registration.getByLabel('Email').fill(`${randomUUID()}@example.test`);
  await registration.getByLabel('Password').fill(randomUUID());
  await registration.getByRole('button', { name: 'Create account', exact: true }).click();
  await page.getByRole('link', { name: 'Open creator space' }).click();
  await page.getByText('Canvas fixture', { exact: true }).waitFor();
  await page.locator('#files').setInputFiles({ name: 'mint.png', mimeType: 'image/png', buffer: image });
  await page.getByLabel('Use in game').fill('Player sprite');
  await page.getByText('Uploaded', { exact: true }).waitFor();
  await page.locator('#prompt').fill('Collect three stars to win on an open board. Use the uploaded PNG as the player. Use a navy background, white player fallback and gold stars. No enemies.');
  const created = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/tasks' && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Generate game' }).click();
  const accepted = await created;
  assert.equal(accepted.status(), 202);
  const { taskId } = await accepted.json();
  await page.getByRole('button', { name: 'Refresh status' }).waitFor();
  await page.reload();
  await page.waitForFunction(() => /Game ready to preview|\([A-Z_]+\)$/.test(document.querySelector('#task-status').textContent), null, { timeout: 330_000 });
  const task = await (await page.request.get(`/api/v1/tasks/${taskId}`)).json();
  assert.equal(task.status, 'succeeded', task.error?.code);
  const { gameId } = task.result;
  const play = `/api/v1/games/${gameId}/play`;
  assert.equal((await page.request.get(play)).status(), 404);
  const spriteLoaded = page.waitForResponse((response) => /\/bundle\/assets\/[a-f0-9-]{36}\.png$/.test(new URL(response.url()).pathname));
  await page.getByRole('button', { name: 'Open preview' }).click();
  assert.equal((await spriteLoaded).status(), 200);
  await page.getByText('Preview running.', { exact: true }).waitFor();
  const frame = page.frameLocator('#screen iframe');
  const canvas = frame.locator('canvas');
  const playerTiles = () => canvas.evaluate((board, color) => {
    const ctx = board.getContext('2d');
    const { data } = ctx.getImageData(0, 0, board.width, board.height);
    const tiles = new Set();
    for (let at = 0; at < data.length; at += 4) {
      if (data[at] !== color[0] || data[at+1] !== color[1] || data[at+2] !== color[2] || data[at+3] !== 255) continue;
      const pixel = at / 4;
      tiles.add(`${Math.floor((pixel % board.width) / 12)},${Math.floor(Math.floor(pixel / board.width) / 12)}`);
    }
    return [...tiles];
  }, rgb);
  assert.deepEqual(await playerTiles(), ['0,0']);
  const right = frame.getByRole('button', { name: 'Right' });
  await right.focus();
  await right.press('Enter');
  let moved = false;
  for (let attempt = 0; attempt < 30 && !moved; attempt++) {
    const tiles = await playerTiles();
    moved = tiles.some((tile) => tile !== '0,0');
    if (!moved) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(moved, 'The uploaded PNG should move with the player');
  await page.getByRole('button', { name: 'Close preview' }).click();
  await page.getByRole('button', { name: 'Publish game' }).click();
  await page.getByText('Published.', { exact: true }).waitFor();
  assert.equal((await page.request.get(play)).status(), 200);
  const publicLink = page.getByRole('link', { name: 'Play published game' });
  await publicLink.waitFor();
  assert.equal(await publicLink.getAttribute('href'), `/play/${gameId}`);
  await page.reload();
  await publicLink.waitFor();
  await publicLink.click();
  await page.waitForURL(new URL(`/play/${gameId}`, origin).href);
  await page.getByText('Game running.', { exact: true }).waitFor();
  console.log(JSON.stringify({ taskId, gameId, verified: 'upload, reload, canvas pixels, movement, explicit publish and public play link' }));
} finally {
  await browser.close();
}
