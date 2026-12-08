import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { writeSync } from 'node:fs';
import { chromium, errors } from 'playwright';
import { demos, spriteFor } from '../scripts/product/demo-scenes.mjs';
import { uuid } from '../src/web/scene-contract.js';

const api = '/api/v1';
const actionTimeout = 20_000;
const generationTimeout = 920_000;
const generatedSprite = { art: Array(12).fill('FFFFFFFFFFFF'), inks: { F: '#17C293' } };
const directions = [[1, 0, 'Right'], [-1, 0, 'Left'], [0, 1, 'Down'], [0, -1, 'Up']];
const emit = (record) => console.log(JSON.stringify(record));
const reply = (page, path, method) => page.waitForResponse((response) =>
  new URL(response.url()).pathname === path && response.request().method() === method);
let origin;
let stage = 'arguments';
let substep = 'validate arguments';
let publicPlayer;
let publicGameId;

// Never include raw Playwright errors or assertion values in failure output.
class TestFailure extends Error {}
function reportFailure(reason) {
  writeSync(2, `${JSON.stringify({ event: 'g5_browser_failed', stage, substep,
    player: publicPlayer, gameId: publicGameId, reason })}\n`);
}

async function newPage(browser, options) {
  const page = await browser.newPage({ baseURL: origin, ...options });
  page.setDefaultTimeout(actionTimeout);
  return page;
}

async function account(page, name, resume = false) {
  substep = 'open auth page';
  await page.goto('/auth');
  const supplied = name === 'Demo creator' && Boolean(process.env.G5_CREATOR_EMAIL || process.env.G5_CREATOR_PASSWORD);
  if (supplied || resume) {
    substep = 'sign in as creator';
    const email = process.env.G5_CREATOR_EMAIL;
    const password = process.env.G5_CREATOR_PASSWORD;
    if (!email || !password) throw new TestFailure('Creator account configuration is incomplete');
    const login = page.locator('#login');
    await login.getByLabel('Email').fill(email);
    await login.getByLabel('Password').fill(password);
    await login.getByRole('button', { name: 'Sign in', exact: true }).click();
  } else {
    substep = 'register account';
    await page.getByRole('button', { name: 'Create an account' }).click();
    const form = page.locator('#register');
    await form.getByLabel('Display name').fill(name);
    await form.getByLabel('Email').fill(`${randomUUID()}@example.test`);
    await form.getByLabel('Password').fill(randomUUID());
    await form.getByRole('button', { name: 'Create account', exact: true }).click();
  }
  substep = 'confirm authenticated session';
  await page.getByRole('link', { name: 'Open creator space' }).waitFor();
  const me = await page.request.get(`${api}/auth/me`);
  assert.equal(me.status(), 200);
  return (await me.json()).user.id;
}

function pathTo(grid, from, target) {
  const key = ({ x, y }) => `${x},${y}`;
  const blocked = new Set(grid.walls.map(key));
  const seen = new Set([key(from)]);
  const queue = [{ x: from.x, y: from.y, parent: null }];
  for (const cell of queue) {
    if (key(cell) === key(target)) {
      const route = [];
      for (let part = cell; part.parent; part = part.parent) route.push(part);
      return route.reverse();
    }
    for (const [dx, dy, direction] of directions) {
      const x = cell.x + dx;
      const y = cell.y + dy;
      const next = { x, y, direction, parent: cell };
      if (x < 0 || y < 0 || x >= grid.width || y >= grid.height || blocked.has(key(next)) || seen.has(key(next))) continue;
      seen.add(key(next));
      queue.push(next);
    }
  }
  throw new TestFailure('No route to the gameplay goal');
}

async function step(frame, position, direction, marker) {
  const canvas = frame.locator('canvas');
  const button = frame.getByRole('button', { name: direction, exact: true });
  const matches = () => canvas.evaluate((board, { x, y, pixel }) => {
    const color = board.getContext('2d').getImageData(x * 12 + pixel.x, y * 12 + pixel.y, 1, 1).data;
    return pixel.rgb.every((value, i) => color[i] === value) && color[3] === 255;
  }, { ...position, pixel: marker });
  for (let attempt = 0; attempt < 5; attempt++) {
    if (await matches()) return;
    await button.press(`Arrow${direction}`, { delay: 110 });
  }
  if (!(await matches())) throw new TestFailure('Player sprite did not reach the next cell');
}

function readMarker({ art, inks }) {
  const y = art.findIndex((row) => /[^.]/.test(row));
  const x = art[y].search(/[^.]/);
  return { x, y, rgb: [...Buffer.from(inks[art[y][x]].slice(1), 'hex')] };
}

async function playRound(frame, scene, fixture) {
  const marker = readMarker(fixture ?? generatedSprite);
  let at = scene.player;
  if (!fixture) {
    assert.equal(scene.rules.win.kind, 'survive');
    assert.equal(scene.rules.timeLimitSec, 10);
    assert.deepEqual(scene.entities.map(({ type }) => type), ['chaser']);
    assert.equal(scene.grid.walls.length, 0);
    const floor = directions.map(([dx, dy]) => ({ x: at.x + dx, y: at.y + dy })).find(({ x, y }) =>
      x >= 0 && y >= 0 && x < scene.grid.width && y < scene.grid.height);
    assert.ok(floor);
    for (const next of pathTo(scene.grid, at, floor)) await step(frame, next, next.direction, marker);
    return;
  }
  const goals = scene.entities.filter(({ type }) => type === (fixture.win.kind === 'collect' ? 'collectible' : 'exit'));
  assert.deepEqual(scene.rules.win, fixture.win);
  for (const goal of goals) {
    for (const next of pathTo(scene.grid, at, goal)) {
      if ((await frame.locator('#hud').textContent()) === 'You won.') return;
      await step(frame, next, next.direction, marker);
      at = next;
    }
  }
}

async function createGame(creator, other, guest, ownerId, resumeId) {
  let taskId = resumeId;
  let artifactId;
  if (taskId) {
    stage = 'resume task';
    substep = 'open task preview page';
    await creator.goto(`/create/tasks/${taskId}/preview`);
  } else {
    stage = 'upload';
    substep = 'open creator space';
    await creator.getByRole('link', { name: 'Open creator space' }).click();
    substep = 'upload player sprite';
    const sprite = await spriteFor(generatedSprite.art, generatedSprite.inks);
    const [upload] = await Promise.all([
      creator.waitForResponse((response) => /^\/api\/v1\/uploads\/[^/]+\/complete$/.test(new URL(response.url()).pathname)),
      creator.locator('#files').setInputFiles({ name: 'mint-pilot.png', mimeType: 'image/png', buffer: sprite }),
      creator.getByLabel('Use in game').fill('Player sprite'),
    ]);
    assert.equal(upload.status(), 200);
    artifactId = (await upload.json()).artifact.id;
    const completePath = `${api}/uploads/${artifactId}/complete`;
    substep = 'verify upload ownership';
    assert.equal((await other.request.post(completePath, { headers: { Origin: origin } })).status(), 404);
    assert.equal((await creator.request.post(completePath, { headers: { Origin: origin } })).status(), 200);
    await creator.getByText('Uploaded', { exact: true }).waitFor();
    stage = 'submit task';
    substep = 'submit generation prompt';
    await creator.locator('#prompt').fill('Make a game called Ten Seconds in the Glasshouse. Survive exactly ten seconds against exactly one slow chasing beetle. Use an open 12 by 10 board without walls, exits or collectibles. Player speed 5, enemy speed 1, and player health 5. Use the uploaded PNG as the player sprite. Use a dark plum background and a yellow accent.');
    const [response] = await Promise.all([
      reply(creator, `${api}/tasks`, 'POST'),
      creator.getByRole('button', { name: 'Generate game' }).click(),
    ]);
    if (response.status() !== 202) {
      const { error } = await response.json();
      emit({ event: 'task_rejected', status: response.status(), code: error?.code, requestId: await response.headerValue('x-request-id') });
    }
    assert.equal(response.status(), 202);
    taskId = (await response.json()).taskId;
    emit({ event: 'task_accepted', ownerId, artifactId, taskId, requestId: await response.headerValue('x-request-id') });
    substep = 'reload task status';
    await creator.getByRole('button', { name: 'Refresh status' }).waitFor();
    await creator.reload();
  }
  stage = 'generation and ownership';
  substep = 'verify task ownership';
  assert.equal((await other.request.get(`${api}/tasks/${taskId}`)).status(), 404);
  assert.equal((await guest.request.get(`${api}/tasks/${taskId}`)).status(), 401);
  substep = 'wait for generation result';
  await creator.waitForFunction(() => {
    const text = document.querySelector('#task-status').textContent;
    return text === 'Game ready to preview.' || /\([A-Z][A-Z_]+\)$/.test(text);
  }, null, { timeout: generationTimeout });
  const task = await (await creator.request.get(`${api}/tasks/${taskId}`)).json();
  if (task.status !== 'succeeded') {
    emit({ event: 'task_not_succeeded', taskId, code: task.error?.code });
    throw new TestFailure('Generation did not succeed');
  }
  const { gameId, versionId } = task.result;
  emit({ event: 'task_succeeded', taskId, gameId, versionId, attempt: task.attempt });
  substep = 'verify successful agent steps';
  const steps = await (await creator.request.get(`${api}/tasks/${taskId}/steps`)).json();
  for (const role of ['planner', 'generator', 'validator', 'artifact']) {
    assert.ok(steps.steps.some((step) => step.runAttempt === task.attempt && step.role === role && step.status === 'succeeded'));
  }
  await creator.locator('#steps li').first().waitFor();
  substep = 'verify preview ownership and publication access';
  assert.equal((await other.request.get(`${api}/tasks/${taskId}/preview`)).status(), 404);
  const desc = await (await creator.request.get(`${api}/tasks/${taskId}/preview`)).json();
  assert.equal((await other.request.get(desc.manifestUrl)).status(), 404);
  assert.equal((await guest.request.get(desc.manifestUrl)).status(), 401);
  const publicPath = `${api}/games/${gameId}`;
  const publicStatus = (await guest.request.get(`${publicPath}/play`)).status();
  if (!resumeId || publicStatus !== 200) {
    assert.equal(publicStatus, 404);
    assert.equal((await guest.request.get(publicPath)).status(), 404);
    assert.equal((await other.request.post(`${publicPath}/publish`, { headers: { Origin: origin,
      'Idempotency-Key': randomUUID() }, data: { versionId } })).status(), 404);
  }
  stage = 'draft gameplay';
  substep = 'open live preview';
  // Reopen explicitly on resume too, so the 10-second round starts after the API checks.
  if (resumeId) await creator.getByRole('button', { name: 'Close preview' }).click();
  await creator.getByRole('button', { name: 'Open preview' }).click();
  await creator.getByText('Preview running.', { exact: true }).waitFor();
  substep = 'verify draft scene and move player';
  const sceneResponse = await creator.request.get(`${desc.bundleBaseUrl}scene.json`);
  assert.equal(sceneResponse.status(), 200);
  const scene = await sceneResponse.json();
  if (artifactId) assert.equal(scene.player.sprite, `assets/${artifactId}.png`);
  await playRound(creator.frameLocator('#screen iframe'), scene);
  substep = 'wait for draft win';
  await creator.getByText('Game won.', { exact: true }).waitFor({ timeout: 25_000 });
  substep = 'close live preview';
  await creator.getByRole('button', { name: 'Close preview' }).click();
  stage = 'publish';
  substep = 'verify published version';
  if (publicStatus !== 200) {
    const [response] = await Promise.all([
      reply(creator, `${publicPath}/publish`, 'POST'),
      creator.getByRole('button', { name: 'Publish game' }).click(),
    ]);
    assert.equal(response.status(), 200);
    const record = await response.json();
    assert.equal(record.versionId, versionId);
    emit({ event: 'published', taskId, gameId, versionId, publishedAt: record.publishedAt,
      requestId: await response.headerValue('x-request-id') });
  }
  await creator.getByRole('link', { name: 'Play published game' }).waitFor();
  return { gameId, versionId };
}

async function play(page, player, gameId, { fixture, generated, versionId, fault }) {
  publicPlayer = player;
  publicGameId = gameId;
  const publicPath = `${api}/games/${gameId}`;
  const captures = new Map();
  const listener = (response) => {
    const url = new URL(response.url());
    if (url.origin !== origin || !url.pathname.startsWith(`${publicPath}/`) ||
        response.request().method() !== 'GET' || !response.ok()) return;
    // Start the body read while Chromium still owns the request. A later navigation
    // can evict it. Keep the evidence from this response even after its page is gone.
    captures.set(url.pathname, Promise.all([response.body(), response.headerValue('x-request-id')])
      .then(([bytes, requestId]) => ({ bytes, requestId }), () => null));
  };
  async function readCapture(path) {
    const capture = captures.get(path);
    if (!capture) throw new TestFailure('Expected browser response on the published version path');
    const result = await capture;
    if (!result?.bytes.length) throw new TestFailure('Could not capture browser response bytes');
    if (!uuid.test(result.requestId)) throw new TestFailure('Browser response has no valid request ID');
    return result;
  }
  page.on('response', listener);
  try {
    substep = 'find game in Home library';
    await page.bringToFront();
    await page.goto('/');
    await page.getByRole('heading', { name: 'Game library' }).waitFor();
    const playLink = page.locator(`a[href="/play/${gameId}"]`);
    const card = page.locator('article').filter({ has: playLink });
    const more = page.getByRole('button', { name: 'Load more games' });
    for (;;) {
      const catalogStatus = page.getByText(/^(?:[0-9]+ games? shown\.|No games have been published yet\.)$/);
      await catalogStatus.waitFor();
      if (await card.count()) break;
      if (!(await more.isVisible())) throw new TestFailure('Expected game in Home library');
      await more.click();
    }
    substep = 'load and capture Home cover';
    const cover = card.getByRole('img');
    await cover.scrollIntoViewIfNeeded();
    const coverUrl = await cover.getAttribute('src');
    await page.waitForFunction((url) => [...document.images].some((img) => img.getAttribute('src') === url && img.naturalWidth > 0), coverUrl);
    const coverCapture = await readCapture(coverUrl);
    substep = 'open published Play page';
    if (fault) await page.route(`**${publicPath}/versions/*/bundle/scene.json`, (route) => route.abort(), { times: 1 });
    await card.locator(playLink).click();
    const frameLocator = '#play-screen iframe';
    if (fault) {
      substep = 'verify scene failure and retry';
      const retry = page.getByRole('button', { name: 'Retry loading game' });
      await retry.waitFor();
      assert.equal(await page.locator(frameLocator).count(), 0);
      await retry.click();
      emit({ event: 'browser_retry', player, gameId, fault: 'one intercepted scene request' });
    }
    substep = 'wait for isolated runtime';
    const running = page.getByText('Game running.', { exact: true });
    await running.waitFor();
    const iframe = page.locator(frameLocator);
    assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts');
    assert.equal(await iframe.getAttribute('referrerpolicy'), 'no-referrer');
    assert.notEqual(new URL(await iframe.getAttribute('src')).hostname, new URL(origin).hostname);
    substep = 'verify published descriptor and cover version';
    const playPath = `${publicPath}/play`;
    const descriptor = await readCapture(playPath);
    const desc = JSON.parse(descriptor.bytes.toString('utf8'));
    assert.equal(desc.gameId, gameId);
    if (versionId) assert.equal(desc.versionId, versionId);
    assert.equal(coverUrl, `${desc.bundleBaseUrl}assets/cover.png`);
    substep = 'read published scene';
    const scenePath = `${desc.bundleBaseUrl}scene.json`;
    const sceneCapture = await readCapture(scenePath);
    const scene = JSON.parse(sceneCapture.bytes.toString('utf8'));
    const frame = page.frameLocator(frameLocator);
    if (fixture || generated) {
      substep = 'play round with runtime controls';
      assert.ok(scene.player.sprite);
      await playRound(frame, scene, fixture);
      substep = 'wait for public win';
      await page.getByText('You won!', { exact: true }).waitFor({ timeout: 25_000 });
    }
    substep = 'verify captured bundle evidence';
    const manifestPath = `${desc.bundleBaseUrl}manifest.json`;
    const evidence = [[coverUrl, coverCapture], [playPath, descriptor],
      [manifestPath, await readCapture(manifestPath)], [scenePath, sceneCapture]];
    if (fixture || generated) {
      const spritePath = `${desc.bundleBaseUrl}${scene.player.sprite}`;
      evidence.push([spritePath, await readCapture(spritePath)]);
    }
    const reads = evidence.map(([path, { bytes, requestId }]) => ({
      path, requestId, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    }));
    substep = 'restart game';
    await page.getByRole('button', { name: 'Restart game' }).click();
    await running.waitFor();
    substep = 'exit game to Home';
    await frame.getByRole('button', { name: 'Exit game' }).click();
    await page.waitForURL('/');
    emit({ event: 'public_play', player, gameId, versionId: desc.versionId, outcome: fixture || generated ? 'win' : 'ready', reads });
  } finally { page.off('response', listener); }
}

let browser;
let deadline;
try {
  const args = process.argv.slice(2);
  const mode = args[0] ?? '--seeded';
  const id = args[1];
  assert.ok((['--create', '--seeded'].includes(mode) && args.length <= 1) ||
    (['--resume', '--play'].includes(mode) && args.length === 2 && uuid.test(id)));
  substep = 'configure browser origin';
  origin = new URL(process.env.G5_BROWSER_ORIGIN ?? 'http://localhost:8080').origin;
  const mayGenerate = mode === '--create' || mode === '--resume';
  deadline = setTimeout(() => {
    reportFailure('Overall browser test deadline exceeded');
    process.exit(1);
  }, mayGenerate ? generationTimeout + 180_000 : 180_000);
  stage = 'browser startup';
  substep = 'launch Chromium';
  browser = await chromium.launch({ timeout: actionTimeout });
  substep = 'verify anonymous browser session';
  const guest = await newPage(browser, { viewport: { width: 390, height: 840 }, isMobile: true, hasTouch: true });
  assert.equal((await guest.request.get(`${api}/auth/me`)).status(), 401);
  if (mode === '--play') {
    stage = 'public replay';
    await play(guest, 'guest', id, { fixture: demos.find(({ gameId }) => gameId === id) });
  } else {
    stage = 'independent account';
    substep = 'create independent browser context';
    const other = await newPage(browser, { viewport: { width: 1280, height: 900 } });
    const otherId = await account(other, 'Demo player B');
    if (mayGenerate) {
      stage = 'creator account';
      substep = 'create creator browser context';
      const creator = await newPage(browser, { viewport: { width: 1100, height: 820 } });
      const ownerId = await account(creator, 'Demo creator', mode === '--resume');
      substep = 'verify distinct creator and player accounts';
      assert.notEqual(ownerId, otherId);
      const generated = await createGame(creator, other, guest, ownerId, id);
      substep = 'close creator browser context';
      await creator.close();
      stage = 'generated public play';
      await play(other, 'player B', generated.gameId, { ...generated, generated: true });
      await play(guest, 'guest', generated.gameId, { ...generated, generated: true });
    }
    stage = 'handmade public play';
    for (const [index, fixture] of demos.entries()) {
      await play(other, 'player B', fixture.gameId, { versionId: fixture.versionId, fixture });
      await play(guest, 'guest', fixture.gameId, { versionId: fixture.versionId, fixture, fault: index === 0 });
    }
  }
} catch (error) {
  const reason = error instanceof TestFailure ? error.message : error instanceof errors.TimeoutError ? 'Timed out' :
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
