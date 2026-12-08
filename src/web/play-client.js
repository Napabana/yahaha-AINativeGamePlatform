import { getJSON, openRuntime } from './preview-client.js';
import { uuid } from './scene-contract.js';
import { errorCopy, preferences, t, text } from './ui.js';

const $ = (id) => document.getElementById(id);
const gameId = location.pathname.split('/')[2];
const api = `/api/v1/games/${gameId}`;
const screen = $('play-screen');
const retry = $('retry');
const restart = $('restart');
const goal = $('goal');
const load = $('load-game');
let attempt, closeRuntime, player, failedSession;

function post(path, data, options) {
  return getJSON(`${api}/${path}`, { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data), ...options });
}
function track(session, phase, value = null) {
  const elapsedMs = Math.min(86_400_000, Math.round(performance.now() - session.since));
  const data = { sessionId: session.id, phase, value, elapsedMs };
  const send = () => post('play-events', data, { keepalive: true, signal: AbortSignal.timeout(3000) });
  session.queue = session.queue.then(() => send().catch((error) => {
    if (!error.status) return send();
  })).catch(() => {});
  return session.queue;
}
function closeAttempt() {
  attempt?.abort();
  closeRuntime?.();
  closeRuntime = undefined;
}
function stop() {
  if (player?.opened) void track(player, 'game_exit');
  player = undefined;
  closeAttempt();
}
function status(copy, isError = false) {
  text($('status'), copy);
  $('status').toggleAttribute('data-error', isError);
}
const localized = (en, zh) => () => preferences.language === 'zh-CN' ? zh : en;
const knownErrors = new Set(['ARTIFACT_UNAVAILABLE', 'ARTIFACT_INTEGRITY', 'NOT_FOUND']);
const diagnostics = {
  heartbeatFailed: 'RUNTIME_TIMEOUT', runtimeTimedOut: 'RUNTIME_TIMEOUT', runtimeFailed: 'RUNTIME_FAILED',
  invalidManifest: 'MANIFEST_INVALID', invalidManifestFile: 'MANIFEST_INVALID', incompleteGame: 'MANIFEST_INVALID',
  wrongFileFormat: 'FILE_VERIFICATION_FAILED', fileVerificationFailed: 'FILE_VERIFICATION_FAILED', sceneLoadFailed: 'SCENE_INVALID',
};
function describeGoal({ objective, win, timeLimitSec: seconds }) {
  if (typeof objective === 'string') return t('goalUntimed', { objective });
  if (win.kind === 'survive') return t('surviveFor', { seconds });
  const legacyObjective = win.kind === 'reachExit' ? t('reachExit') : t(win.target === 1 ? 'collectOne' : 'collectMany', { count: win.target });
  return t(seconds ? 'goalTimed' : 'goalUntimed', { objective: legacyObjective, seconds });
}

async function prepare(eager = false) {
  stop();
  load.hidden = restart.hidden = retry.hidden = goal.hidden = true;
  status('loadingGame');
  if (!uuid.test(gameId)) return status('gameUnavailable', true);
  attempt = new AbortController();
  const { signal } = attempt;
  const options = () => ({ credentials: 'omit', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
  const session = player = { id: crypto.randomUUID(), queue: Promise.resolve(), opened: false, since: performance.now() };
  const previous = failedSession;
  function recover(copy, error) {
    const moveToRetry = document.activeElement === document.body || screen.contains(document.activeElement) || document.activeElement === restart;
    if (session.opened) {
      const code = knownErrors.has(error?.code) ? error.code : diagnostics[error?.uiKey] ??
        (error?.name === 'TimeoutError' ? 'RUNTIME_TIMEOUT' : session.ready ? 'RUNTIME_FAILED' : 'LOAD_FAILED');
      void track(session, session.ready ? 'runtime_failed' : 'load_failed', code);
      failedSession = session;
    }
    closeAttempt();
    restart.hidden = true;
    status(copy, true);
    retry.hidden = false;
    if (moveToRetry) retry.focus();
  }
  try {
    await previous?.queue;
    signal.throwIfAborted();
    const descriptor = await post('play-session', { sessionId: session.id, retryOf: previous?.id ?? null }, options());
    if (signal.aborted) return;
    if (failedSession === previous) failedSession = undefined;
    session.opened = true;
    session.launch = async () => {
      if (session.loading || signal.aborted) return;
      session.loading = true;
      const moveFocus = [document.body, load, restart, retry].includes(document.activeElement) || screen.contains(document.activeElement);
      load.hidden = true;
      status('checkingGame');
      try {
        await track(session, 'load_start');
        signal.throwIfAborted();
        if (descriptor.gameId !== gameId || !uuid.test(descriptor.versionId) || typeof descriptor.title !== 'string' ||
            descriptor.bundleBaseUrl !== `${api}/versions/${descriptor.versionId}/bundle/`) throw new Error();
        const { runtimeOrigin } = await getJSON('/runtime-config.json', options());
        signal.throwIfAborted();
        closeRuntime = openRuntime({ descriptor, runtimeOrigin, container: screen, credentials: 'omit', playSession: session.id, onState(state, error, rules) {
          if (signal.aborted) return;
          if (state === 'ready') {
            session.ready = true;
            void track(session, 'load_success');
            text(goal, () => describeGoal(rules));
            goal.hidden = false;
            status(localized('Game loaded. Start playing on the game screen.', '游戏已加载，请在游戏画面中开始游玩。'));
            restart.hidden = false;
            if (moveFocus && [document.body, load].includes(document.activeElement)) screen.querySelector('iframe')?.focus();
          } else if (state === 'started') {
            void track(session, 'game_start');
            window.dispatchEvent(new CustomEvent('yahaha:played', { detail: { id: gameId, title: descriptor.title } }));
            status('gameRunning');
          } else if (state === 'win' || state === 'lose') {
            void track(session, 'game_end', state);
            status(state === 'win' ? 'youWon' : 'gameOver');
            if (screen.contains(document.activeElement)) restart.focus();
          } else if (state === 'closed') {
            stop();
            location.assign('/');
          } else if (state === 'error') {
            recover(() => errorCopy(error, 'runtimeOpenFailed'), error);
          }
        } });
      } catch (error) {
        if (!signal.aborted) recover('loadGameFailed', error);
      }
    };
    text($('game-title'), () => descriptor.title);
    text(document.querySelector('title'), () => `${descriptor.title} | Yahaha`);
    text($('game-version'), localized(`Published version ${descriptor.version}`, `公开版本 ${descriptor.version}`));
    if (eager) await session.launch();
    else {
      status(localized('Load the game when you’re ready.', '准备好后即可加载游戏。'));
      load.hidden = false;
    }
  } catch (error) {
    if (signal.aborted) return;
    if (error.status === 404) status('gameUnavailable', true);
    else recover('loadGameFailed', error);
  }
}
text(load, localized('Load game', '加载游戏'));
load.addEventListener('click', () => player?.launch?.());
retry.addEventListener('click', () => prepare(true));
restart.addEventListener('click', () => prepare(true));
window.addEventListener('pagehide', () => stop());
window.addEventListener('pageshow', (event) => { if (event.persisted) void prepare(); });
void prepare();
