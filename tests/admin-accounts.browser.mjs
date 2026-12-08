import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createApp } from '../src/app.js';
import { migrate, openDatabase } from '../src/db.js';
import { iso } from '../src/http.js';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const port = Number(process.env.ADMIN_ACCOUNTS_TEST_PORT ?? 18783);
const origin = `http://127.0.0.1:${port}`;
const db = openDatabase(':memory:');
let app;
let browser;
const account = (name) => ({ displayName: name, email: `${name.toLowerCase()}@example.test`, password: randomUUID() });

try {
  migrate(db);
  app = createApp({ db, storage: {}, appOrigin: origin, runtimeOrigin: 'http://127.0.0.1:1',
    checkDatabase() {}, startGenerationWorker: false });
  await app.listen({ host: '127.0.0.1', port });
  browser = await chromium.launch();
  const page = async () => (await browser.newContext({ locale: 'en-US', colorScheme: 'light' })).newPage();
  const root = await page();
  const member = await page();
  const recipient = await page();
  const founder = account('Founder');
  const regular = account('Member');
  const invited = account('Invitee');

  async function fill(form, fields) {
    for (const [name, value] of Object.entries(fields)) await form.locator(`[name="${name}"]`).fill(value);
  }
  async function signUp(target, details) {
    await target.goto(`${origin}/auth`);
    await target.locator('[data-mode="register"]').click();
    assert.equal(await target.locator('#register [name="mode"]').count(), 0);
    await fill(target.locator('#register'), details);
    await target.locator('#register button[type="submit"]').click();
    await target.locator('#logout').waitFor();
    assert.equal(await target.locator('#admin-link').isVisible(), false);
  }
  async function login(target, details, mode) {
    await target.locator(`#login [value="${mode}"]`).check();
    await fill(target.locator('#login'), { email: details.email, password: details.password });
    await target.locator('#login button[type="submit"]').click();
  }
  async function submitChange(target, action, email, accept = true) {
    const form = target.locator(`#${action}`);
    await fill(form, { email });
    await form.locator('button[type="submit"]').click();
    await target.locator('#confirm-dialog[open]').waitFor();
    assert.ok((await target.locator('#confirm-target').textContent()).includes(email));
    await target.locator(accept ? '#confirm' : '#cancel').click();
    await target.locator('#confirm-dialog').waitFor({ state: 'hidden' });
  }

  await signUp(root, founder);
  await signUp(member, regular);
  assert.equal(db.prepare('SELECT count(*) AS n FROM operators').get().n, 0);
  // Only the founding operator is seeded by the test host.
  db.prepare('INSERT INTO operators SELECT id, ? FROM users WHERE email=?').run(iso(), founder.email);
  await root.locator('#logout').click();
  await login(root, founder, 'user');
  await root.locator('#admin-link').waitFor();
  assert.equal(new URL(root.url()).pathname, '/auth');
  await root.locator('#logout').click();
  await root.locator('#language-toggle').click();
  await root.locator('#theme-toggle').click();
  await root.getByRole('radio', { name: '管理员', exact: true }).waitFor();
  await login(root, founder, 'admin');
  await root.waitForURL(`${origin}/admin`);
  await root.getByRole('heading', { name: '运营概览', exact: true }).waitFor();
  await root.getByRole('link', { name: '管理员管理', exact: true }).click();
  await root.getByRole('heading', { name: '管理员管理', exact: true }).waitFor();
  assert.equal(await root.locator('html').getAttribute('data-theme'), 'dark');
  await root.locator('#operators').getByText(founder.email, { exact: true }).waitFor();
  assert.equal(await root.locator('[data-revoke]').isDisabled(), true);

  assert.equal((await member.request.get(`${origin}/admin/operators`)).status(), 403);
  await member.locator('#logout').click();
  const denial = member.waitForResponse((response) => response.url() === `${origin}/api/v1/auth/login`);
  await login(member, regular, 'admin');
  assert.equal((await denial).status(), 403);
  await member.getByText(/has no administrator access/).waitFor();
  assert.equal((await member.request.get(`${origin}/api/v1/auth/me`)).status(), 401);
  await login(member, regular, 'user');
  await member.locator('#logout').waitFor();
  assert.equal(await member.locator('#admin-link').isVisible(), false);

  await submitChange(root, 'grant', regular.email, false);
  assert.equal(await root.locator('#operators').getByText(regular.email, { exact: true }).count(), 0);
  await submitChange(root, 'grant', regular.email);
  const row = root.locator('#operators tr').filter({ hasText: regular.email });
  await row.waitFor();
  await member.reload();
  await member.locator('#admin-link').waitFor();
  await row.locator('[data-revoke]').click();
  await root.locator('#confirm-dialog[open] #confirm').click();
  await row.waitFor({ state: 'detached' });
  assert.equal((await member.request.get(`${origin}/admin`)).status(), 403);
  assert.equal((await member.request.get(`${origin}/api/v1/auth/me`)).status(), 200);

  await root.locator('#language-toggle').click();
  await root.getByRole('heading', { name: 'Administrator management', exact: true }).waitFor();
  await submitChange(root, 'invite', invited.email);
  const field = root.locator('#activation-link');
  await field.waitFor();
  const link = new URL(await field.inputValue());
  await root.locator('#hide-link').click();
  assert.equal(await field.inputValue(), '');
  assert.equal(link.origin, origin);
  assert.equal(link.pathname, '/auth/activate');
  assert.equal(link.search, '');
  assert.equal(link.hash.length, 44);
  const activationPage = recipient.waitForRequest((request) => request.isNavigationRequest());
  // Keep fixture secrets out of test diagnostics if navigation fails.
  try { await recipient.goto(link.href); }
  catch { throw new Error('Could not open the activation page'); }
  assert.equal(new URL((await activationPage).url()).hash, '');
  const activation = recipient.locator('#activation');
  await activation.waitFor();
  assert.equal(new URL(recipient.url()).hash, '');
  assert.equal(await recipient.locator('#activation-email').inputValue(), invited.email);
  await fill(activation, { displayName: invited.displayName, password: invited.password });
  await recipient.locator('#activate').click();
  await recipient.getByText(/Account activated/).waitFor();
  assert.equal((await recipient.request.get(`${origin}/api/v1/auth/me`)).status(), 401);
  await recipient.locator('#activation-back').click();
  await login(recipient, invited, 'admin');
  await recipient.waitForURL(`${origin}/admin`);
  await recipient.getByRole('heading', { name: 'Operations overview', exact: true }).waitFor();
  console.log('Administrator account browser acceptance passed');
} finally {
  await browser?.close();
  await app?.close();
  db.close();
}
