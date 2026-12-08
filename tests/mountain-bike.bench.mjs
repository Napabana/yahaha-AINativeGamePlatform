import assert from 'node:assert/strict';
import { keys } from '../src/web/v2-contract.js';

const [playUrl, code = 'ArrowRight', duration = '8'] = process.argv.slice(2);
const seconds = Number(duration);
assert.ok(playUrl && keys.includes(code) && Number.isFinite(seconds) && seconds >= 2 && seconds <= 60,
  'Usage: node tests/mountain-bike.bench.mjs PLAY_URL [KeyboardEvent.code] [seconds: 2–60]');
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ headless: false });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'en-US', colorScheme: 'light' });
  // Instrument the existing bridge, so the same probe works on both revisions.
  await page.addInitScript(() => {
    if (location.pathname !== '/v2/') return;
    const advances = [];
    const display = [];
    const keydowns = [];
    const observed = new WeakSet();
    const pending = new Map();
    let begin, stop, lastFrame, animation;
    const send = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (message, ...rest) {
      if (begin !== undefined && ['reset', 'advance'].includes(message?.type) && Number.isSafeInteger(message.request)) {
        if (!observed.has(this)) {
          observed.add(this);
          this.addEventListener('message', ({ data }) => {
            if (data?.type !== 'state' || !pending.has(data.request)) return;
            const sample = pending.get(data.request);
            pending.delete(data.request);
            const now = performance.now();
            if (!sample.ticks) begin = now;
            else advances.push({ ...sample, ack: now, outcome: data.outcome });
            if (sample.ticks && data.outcome !== 'playing') stop ??= now;
          });
        }
        const now = performance.now();
        const edges = (message.pressed || []).map((key) => {
          const index = keydowns.findLastIndex((event) => event.key === key);
          if (index === -1) return null;
          return keydowns.splice(index, 1)[0].at;
        }).filter((value) => value !== null);
        pending.set(message.request, { sent: now, ticks: message.ticks ?? 0, edges });
      }
      return send.call(this, message, ...rest);
    };
    addEventListener('keydown', (event) => {
      if (begin !== undefined && event.isTrusted && !event.repeat) keydowns.push({ key: event.code, at: performance.now() });
    }, true);
    function frame(now) {
      if (display.length && lastFrame !== undefined) display.push(now - lastFrame);
      else if (lastFrame !== undefined) display.push(now - lastFrame);
      lastFrame = now;
      animation = requestAnimationFrame(frame);
    }
    window.playerBenchmark = {
      start() { begin = performance.now(); animation = requestAnimationFrame(frame); },
      finish() {
        stop ??= performance.now();
        cancelAnimationFrame(animation);
        return { elapsed: stop - begin, advances, display, unmatchedEdges: keydowns.length };
      },
    };
  });
  const sessionResponse = page.waitForResponse((response) => response.url().endsWith('/play-session') && response.ok());
  await page.goto(playUrl);
  const { gameId, versionId, title } = await (await sessionResponse).json();
  await page.locator('#load-game').click();
  const screen = page.frameLocator('#play-screen iframe');
  await screen.locator('#play:enabled').waitFor();
  const frame = page.frames().find((candidate) => new URL(candidate.url()).pathname === '/v2/');
  assert.ok(frame, 'Select the published V2 mountain-bike game');
  assert.ok(await screen.locator(`[data-key="${code}"]`).count(), `The version does not declare ${code}`);
  await frame.evaluate(() => window.playerBenchmark.start());
  await screen.locator('#play').click();
  await screen.locator('#pause:enabled').waitFor();
  for (let i = 0; i < Math.ceil(seconds * 2); i++) {
    if (!(await screen.locator('#pause').isEnabled())) break;
    await page.keyboard.down(code);
    await page.waitForTimeout(350);
    await page.keyboard.up(code);
    await page.waitForTimeout(150);
  }
  const { elapsed, advances, display, unmatchedEdges } = await frame.evaluate(() => window.playerBenchmark.finish());
  assert.ok(elapsed > 0 && advances.length > 1, 'Insufficient completed worker updates');
  const live = advances.filter(({ outcome }) => outcome === 'playing');
  const distribution = (samples) => {
    const sorted = [...samples].sort((a, b) => a - b);
    const at = (p) => sorted.length ? Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(2)) : null;
    return { n: sorted.length, p50: at(.50), p95: at(.95), p99: at(.99), max: at(1) };
  };
  const ticks = live.reduce((total, step) => total + step.ticks, 0);
  console.log(JSON.stringify({ gameId, versionId, title, code, chromium: browser.version(),
    sampledMs: Math.round(elapsed), outcome: advances.at(-1).outcome, ticksInPlayingReplies: ticks,
    completedAdvances: advances.length, batchedAdvances: advances.filter(({ ticks }) => ticks > 1).length,
    liveWorkerCompletionIntervalMs: distribution(live.slice(1).map((step, i) => step.ack - live[i].ack)),
    workerRoundTripMs: distribution(advances.map(({ ack, sent }) => ack - sent)),
    inputToDispatchMs: distribution(advances.flatMap(({ sent, edges }) => edges.map((at) => sent - at))),
    inputToWorkerDrawAckMs: distribution(advances.flatMap(({ ack, edges }) => edges.map((at) => ack - at))),
    iframeAnimationCallbackIntervalMs: distribution(display), unmatchedEdges,
  }, null, 2));
} finally {
  await browser.close();
}
