import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import { migrate, openDatabase } from '../src/db.js';
import { iso, sha256 } from '../src/http.js';

// Use the host's Playwright and Chromium. PLAYWRIGHT_MODULE may be a file URL.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const db = openDatabase(':memory:');
const port = Number(process.env.RECOVERY_TEST_PORT ?? 18743);
const origin = `http://127.0.0.1:${port}`;
const api = '/api/v1';
const headers = { Origin: origin };
const objects = new Map();
const put = async (key, bytes) => { objects.set(key, Buffer.from(bytes)); return true; };
const read = async (key) => objects.has(key) ? { bytes: objects.get(key) } : null;
const storage = { bucket: 'fixture', async check() {}, putImage: put, readImage: read,
  putObject: (key, _type, bytes) => put(key, bytes), readObject: read };
let app;
let browser;
try {
  migrate(db);
  app = createApp({ db, storage, appOrigin: origin, runtimeOrigin: 'http://127.0.0.1:1', checkDatabase() {},
    manifestKey: '0'.repeat(64), manifestKeyId: 'fixture', startGenerationWorker: false,
    model: { name: 'gpt-6.2-sol', endpoint: 'http://127.0.0.1:1/v1/responses', getKey: () => 'fixture-only' } });
  await app.listen({ host: '127.0.0.1', port });
  browser = await chromium.launch();
  const context = await browser.newContext({ locale: 'en-US', colorScheme: 'light' });
  const page = await context.newPage();
  async function signup(ctx, name) {
    const response = await ctx.request.post(`${origin}${api}/auth/register`, {
      headers, data: { email: `${name.toLowerCase().replaceAll(' ', '-')}@example.test`, displayName: name, password: randomUUID() },
    });
    assert.equal(response.status(), 201, await response.text());
    return (await response.json()).user.id;
  }
  const owner = await signup(context, 'Author A');
  async function upload(filename, mimeType, bytes) {
    const reservation = await context.request.post(`${origin}${api}/uploads`, { headers: { ...headers, 'Idempotency-Key': randomUUID() },
      data: { filename, mimeType, size: bytes.length, sha256: sha256(bytes) } });
    assert.equal(reservation.status(), 201, await reservation.text());
    const { artifactId, uploadUrl } = await reservation.json();
    assert.equal((await context.request.put(origin + uploadUrl, { headers: { ...headers, 'Content-Type': mimeType }, data: bytes })).status(), 204);
    assert.equal((await context.request.post(`${origin}${api}/uploads/${artifactId}/complete`, { headers })).status(), 200);
    return artifactId;
  }
  const brief = 'Collect three blue tokens.\nReturn to the gate with all three.';
  const rules = 'Collect all three. <b>This is shown as literal text.</b>';
  const sprite = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'blue' } }).png().toBuffer();
  const image = await upload('token.png', 'image/png', sprite);
  const rule = await upload('scoring.txt', 'text/plain', Buffer.from(rules));
  const id = randomUUID();
  db.prepare(`INSERT INTO generation_tasks(id,owner_id,prompt,status,created_at,updated_at,finished_at,attempt,v2_run,multimodal,error_code)
    VALUES (?,?,?,'failed',?,?,?,1,1,1,'PLAN_INVALID')`).run(id, owner, brief, iso(), iso(), iso());
  db.prepare('INSERT INTO task_assets VALUES (?,?,?,?)').run(id, image, owner, 'Token sprite');
  db.prepare('INSERT INTO task_references VALUES (?,?,?,?)').run(id, rule, owner, 'Scoring');
  // Seed the retained video representation because the host has no media daemon.
  const video = randomUUID();
  const videoKey = `uploads/${owner}/${video}/reference`;
  const jpeg = (await sharp(sprite).jpeg().toBuffer()).toString('base64');
  const frames = [{ atMs: 0, jpeg }, { atMs: 420, jpeg }];
  const record = Buffer.from(JSON.stringify({ version: 1, durationMs: 800, frames }));
  objects.set(videoKey, record);
  db.prepare(`INSERT INTO create_references(id,owner_id,status,storage_key,original_mime,original_size,original_sha256,size,sha256,created_at,expires_at)
    VALUES (?,?,'ready',?,'video/mp4',1000,?,?,?,?,?)`).run(video, owner, videoKey, sha256('fixture-video'), record.length, sha256(record), iso(), iso());
  db.prepare('INSERT INTO task_references VALUES (?,?,?,?)').run(id, video, owner, 'Gate movement');
  const path = `/create/tasks/${id}`;
  await page.goto(origin + path);
  await page.locator('#retry-step').waitFor();
  assert.equal(await page.locator('.input-brief').textContent(), brief);
  assert.equal(await page.locator('#technical').getAttribute('open'), null);
  await page.locator('a[href="/create"]').click();
  await page.waitForURL(origin + '/create');
  await page.locator('#generate:enabled').waitFor();
  assert.equal(await page.locator('#prompt').inputValue(), '');
  assert.equal(await page.locator('.assets li').count(), 0);
  assert.equal(await page.locator('#stage').isVisible(), false);
  await page.goBack();
  await page.locator('#retry-step').waitFor();
  assert.equal(await page.locator('.input-brief').textContent(), brief);
  const second = await context.newPage();
  await second.goto(origin + '/create');
  await second.locator('#generate:enabled').waitFor();
  assert.equal(await second.locator('#prompt').inputValue(), '');
  await page.locator('#open-history').click();
  await page.locator(`[data-task-id="${id}"] a`).click();
  await page.waitForURL(`${origin}/create/history?task=${id}`);
  await page.reload();
  const recovered = page.locator('#history-inputs');
  await recovered.locator('.input-brief').waitFor();
  assert.equal(await recovered.locator('.input-brief').textContent(), brief);
  await recovered.getByText('token.png').waitFor();
  await recovered.getByText('scoring.txt').waitFor();
  await page.waitForFunction(() => document.querySelector('#history-inputs img')?.naturalWidth > 0);
  await recovered.getByText('Read rules', { exact: true }).click();
  await recovered.getByText(rules, { exact: true }).waitFor();
  await recovered.getByText('View sampled frames', { exact: true }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('#history-inputs figure img')].filter((img) => img.naturalWidth).length === 2);
  const samples = await context.request.get(`${origin}${api}/tasks/${id}/inputs/${video}`);
  assert.equal(samples.status(), 200);
  assert.deepEqual(await samples.json(), { durationMs: 800, frames });
  const retry = page.waitForResponse((res) => res.url().endsWith(`/tasks/${id}/retry`));
  await page.locator('#retry-step').click();
  assert.equal((await retry).status(), 202);
  await page.getByText('Retry queued.', { exact: true }).waitFor();
  // Advance the browser fixture deterministically. The API suite exercises the worker.
  db.prepare(`UPDATE generation_tasks SET status='failed',v2_run=2,attempt=2,error_code='PLAN_INVALID',finished_at=?,updated_at=? WHERE id=?`)
    .run(iso(), iso(), id);
  await page.locator('#edit-inputs').click();
  await page.locator('#generate:enabled').waitFor();
  assert.equal(await page.locator('#prompt').inputValue(), brief);
  assert.equal(await page.locator('#brief .assets li').count(), 3);
  assert.equal(await second.locator('#prompt').inputValue(), '');
  const changed = `${brief}\nAdd a second gate.`;
  await page.locator('#prompt').fill(changed);
  const submit = page.waitForResponse((res) => res.url() === `${origin}${api}/tasks` && res.request().method() === 'POST');
  await page.locator('#generate').click();
  const response = await submit;
  assert.equal(response.status(), 202, await response.text());
  const child = (await response.json()).taskId;
  await page.waitForURL(`${origin}/create/tasks/${child}`);
  await page.reload();
  await page.locator('.input-brief').waitFor();
  assert.equal(await page.locator('.input-brief').textContent(), changed);
  const inputs = await (await context.request.get(`${origin}${api}/tasks/${child}/inputs`)).json();
  assert.equal(inputs.sourceTaskId, id);
  assert.deepEqual(inputs.attachments.map(({ artifactId }) => artifactId).sort(), [image, rule, video].sort());
  await page.locator('#language-toggle').click();
  await page.getByRole('heading', { name: '原始输入' }).waitFor();
  await page.locator('#theme-toggle').click();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  const other = await browser.newContext();
  await signup(other, 'Reader B');
  for (const url of [path, `${path}/edit`, `${path}/preview`, `${api}/tasks/${id}/inputs`,
    ...[image, rule, video].map((artifactId) => `${api}/tasks/${id}/inputs/${artifactId}`)]) {
    assert.equal((await other.request.get(origin + url)).status(), 404, url);
  }
  await second.goto(origin + '/auth');
  await second.locator('#logout').click();
  await page.waitForURL(origin + '/auth');
  await signup(context, 'Switched B');
  await page.goto(origin + '/create');
  await page.locator('#generate:enabled').waitFor();
  assert.equal(await page.locator('#creator').textContent(), 'Switched B');
  assert.equal(await page.locator('#prompt').inputValue(), '');
  assert.equal((await context.request.get(origin + path)).status(), 404);
  console.log('Create recovery browser acceptance passed');
} finally {
  await browser?.close();
  await app?.close();
  db.close();
}
