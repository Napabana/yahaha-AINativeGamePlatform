import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { createApp } from '../src/app.js';
import { migrate, openDatabase } from '../src/db.js';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
for (const variable of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET']) {
  delete process.env[variable];
}
const probe = createServer();
await new Promise((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve));
const { port } = probe.address();
await new Promise((resolve) => probe.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const db = openDatabase(':memory:');
let app;
let browser;
try {
  migrate(db);
  app = createApp({ db, storage: {}, appOrigin: origin, runtimeOrigin: 'http://127.0.0.1:1', startGenerationWorker: false });
  await app.listen({ host: '127.0.0.1', port });
  browser = await chromium.launch();
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 360, height: 800 } });
  const starts = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/auth/oauth/')) starts.push(request.url());
  });
  const external = [];
  await page.route('**/*', (route) => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    external.push(route.request().url());
    return route.abort();
  });
  await page.goto(`${origin}/auth`);
  await page.locator('#login').waitFor();
  await page.getByText('未配置，当前演示请使用邮箱登录', { exact: true }).waitFor();
  async function disabled(name) {
    const button = page.locator(`#oauth-${name}`);
    await button.waitFor();
    assert.equal(await button.isDisabled(), true);
    assert.match(await button.getAttribute('aria-describedby'), /oauth-unconfigured/);
  }
  for (const name of ['google', 'github']) await disabled(name);
  assert.equal(await page.getByRole('button', { name: 'Sign in with Google', exact: true }).isVisible(), true);
  await page.getByRole('radio', { name: 'Administrator', exact: true }).check();
  for (const name of ['google', 'github']) await disabled(name);
  await page.locator('#language-toggle').click();
  await page.getByRole('button', { name: '使用 GitHub 登录', exact: true }).waitFor();
  await page.locator('#language-toggle').click();

  const email = 'browser-oauth@example.test';
  const password = randomUUID();
  await page.locator('[data-mode="register"]').click();
  await page.getByRole('button', { name: 'Sign up with GitHub', exact: true }).waitFor();
  for (const name of ['google', 'github']) await disabled(name);
  for (const [field, value] of Object.entries({ email, password, displayName: 'Loopback browser' })) {
    await page.locator(`#register [name="${field}"]`).fill(value);
  }
  await page.locator('#register button[type="submit"]').click();
  await page.getByRole('button', { name: 'Link Google', exact: true }).waitFor();
  for (const name of ['google', 'github']) await disabled(name);
  await page.locator('#logout').click();
  await page.locator('#login [name="email"]').fill(email);
  await page.locator('#login [name="password"]').fill(password);
  await page.locator('#login button[type="submit"]').click();
  await page.locator('#logout').waitFor();
  assert.equal(await page.locator('#identity').textContent(), email);
  assert.equal(await page.locator('#admin-link').isVisible(), false);
  await page.locator('#logout').click();
  await page.locator('#login').waitFor();
  await page.goto(`${origin}/auth?oauth=signed-in`);
  await page.getByRole('status').getByText(/Could not complete provider/).waitFor();
  assert.deepEqual(starts, []);
  assert.deepEqual(external, []);
} finally {
  await browser?.close();
  await app?.close();
  db.close();
}
