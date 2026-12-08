import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = new URL(process.env.REVIEWER_APP_ORIGIN ?? 'http://localhost:8080').origin;
const { gameId, versionId, title } = JSON.parse(await readFile(
  new URL('../scripts/product/fixtures/coastal-post/public-version.json', import.meta.url), 'utf8'));
const browser = await chromium.launch({ timeout: 20_000 });
try {
  const page = await browser.newPage({ baseURL: origin, locale: 'en-US', colorScheme: 'light' });
  page.setDefaultTimeout(20_000);
  const api = `/api/v1/games/${gameId}`;
  assert.equal((await page.request.get('/api/v1/auth/me')).status(), 401);
  const descriptor = await page.request.get(`${api}/play`);
  assert.equal(descriptor.status(), 200);
  assert.equal((await descriptor.json()).versionId, versionId);

  await page.goto(`/play/${gameId}`);
  await page.getByRole('heading', { name: title, exact: true }).waitFor();
  await page.getByRole('button', { name: 'Load game', exact: true }).click();
  const iframe = page.locator('#play-screen iframe');
  const frame = iframe.contentFrame();
  const start = frame.getByRole('button', { name: 'Start', exact: true });
  await start.click();
  assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts');
  const runtime = new URL(await iframe.getAttribute('src'));
  assert.notEqual(runtime.origin, origin);
  assert.equal(runtime.pathname, '/v2/');
  await page.getByText('Game running.', { exact: true }).waitFor();
  await frame.locator('canvas').focus();
  await page.keyboard.down('ArrowRight');
  try { await page.getByText('You won!', { exact: true }).waitFor(); }
  finally { await page.keyboard.up('ArrowRight'); }
  await frame.getByRole('button', { name: 'Exit', exact: true }).click();
  await page.waitForURL(`${origin}/`);
  console.log(JSON.stringify({ gameId, versionId, verified: 'anonymous Play, isolated V2 runtime, keyboard delivery, exit' }));
} finally {
  await browser.close();
}
