import { spritePattern, spriteReferences, validateScene } from './scene-contract.js';
import { entryV2, jsMime, keys, modulePath, planPath, qaPath, runtimeV2, shaPattern, shotPath, v2Limits } from './v2-contract.js';
import { bind, preferences, t, uiError } from './ui.js';
import { mountPlayer } from './runtime-player.js';

export async function getJSON(url, options) {
  const response = await checkedFetch(url, options);
  return response.status === 204 ? null : response.json();
}
export async function checkedFetch(url, options) {
  const response = await fetch(url, { credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(20_000), ...options });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw Object.assign(new Error(body?.error?.message ?? 'The request could not be completed.'), {
      status: response.status, code: body?.error?.code, requestId: body?.error?.requestId,
    });
  }
  return response;
}
const settingsPath = 'controls.json';
const coverPath = 'assets/cover.png';
function typeOf(path, v2) {
  if (path === coverPath || spritePattern.test(path) || (v2 && shotPath.test(path))) return ['image/png', v2Limits.image];
  if (v2 && (path === entryV2 || modulePath.test(path))) return [jsMime, v2Limits.data];
  if (v2 ? [planPath, qaPath, settingsPath].includes(path) : path === 'scene.json') return ['application/json', v2Limits.data];
  return [];
}
function base64(bytes) {
  const array = new Uint8Array(bytes);
  let text = '';
  for (let i = 0; i < array.length; i += 8192) text += String.fromCharCode(...array.subarray(i, i + 8192));
  return btoa(text);
}
const parse = (bytes) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));

export function openRuntime({ descriptor, runtimeOrigin, container, onState, credentials = 'same-origin', playSession }) {
  const abort = new AbortController();
  const options = { credentials, cache: playSession && credentials === 'omit' ? 'no-cache' : 'no-store',
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]),
    ...(playSession && { headers: { 'X-Play-Session': playSession } }) };
  let frame, player, port, watch, lastSignal, unsubscribe;
  function cleanup() {
    abort.abort();
    clearTimeout(watch);
    document.removeEventListener('visibilitychange', onVisibility);
    unsubscribe?.();
    port?.close();
    player?.close();
  }
  function fail(error) {
    if (abort.signal.aborted) return;
    cleanup();
    onState('error', error);
  }
  function expectHeartbeat() {
    lastSignal = performance.now();
    clearTimeout(watch);
    watch = setTimeout(checkHeartbeat, 5000);
  }
  function onVisibility() {
    if (!document.hidden && !abort.signal.aborted) expectHeartbeat();
  }
  function checkHeartbeat() {
    if (document.hidden || performance.now() - lastSignal < 5000) watch = setTimeout(checkHeartbeat, 5000);
    else fail(uiError('heartbeatFailed'));
  }
  async function load() {
    const base = descriptor.bundleBaseUrl;
    if (typeof base !== 'string' || !base.startsWith('/api/v1/') || new URL(base, location.origin).origin !== location.origin ||
        !base.endsWith('/bundle/') || descriptor.manifestUrl !== `${base}manifest.json`) throw uiError('invalidGameAddress');
    const manifest = await getJSON(descriptor.manifestUrl, options);
    const v2 = manifest.runtime === runtimeV2;
    if (manifest.gameId !== descriptor.gameId || manifest.versionId !== descriptor.versionId || manifest.schemaVersion !== (v2 ? 2 : 1) ||
        (!v2 && manifest.runtime !== 'canvas-2d-v1') || manifest.entry !== (v2 ? entryV2 : 'scene.json') || manifest.cover !== coverPath ||
        !Array.isArray(manifest.files) || manifest.files.length > (v2 ? v2Limits.files : 5)) throw uiError('invalidManifest');
    const files = new Map();
    let total = 0;
    let previous = '';
    for (const file of manifest.files) {
      if (!file || typeof file.path !== 'string' || file.path <= previous) throw uiError('invalidManifestFile');
      const [type, limit] = typeOf(file.path, v2);
      if (!type || file.mimeType !== type || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > limit ||
          typeof file.sha256 !== 'string' || !shaPattern.test(file.sha256)) throw uiError('invalidManifestFile');
      previous = file.path;
      files.set(file.path, file);
      total += file.size;
    }
    const required = v2 ? [entryV2, settingsPath, 'modules/main.js', coverPath] : ['scene.json', coverPath];
    if (!required.every((path) => files.has(path)) || total > (v2 ? v2Limits.total : 14 * 1024 * 1024)) throw uiError('incompleteGame');
    async function read(path) {
      const file = files.get(path);
      const response = await checkedFetch(`${base}${path}`, options);
      const mime = file.mimeType === jsMime ? 'application/octet-stream' : file.mimeType;
      if (response.headers.get('content-type')?.split(';')[0] !== mime || Number(response.headers.get('content-length')) !== file.size) {
        await response.body?.cancel();
        throw uiError('wrongFileFormat');
      }
      const bytes = await response.arrayBuffer();
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (n) => n.toString(16).padStart(2, '0')).join('');
      if (bytes.byteLength !== file.size || digest !== file.sha256) throw uiError('fileVerificationFailed');
      return bytes;
    }
    const sessionId = crypto.randomUUID();
    const appearance = () => ({ language: preferences.language, theme: preferences.theme });
    let payload, rules, transfers = [];
    if (v2) {
      const settings = parse(await read(settingsPath));
      if (typeof settings?.objective !== 'string' || !Array.isArray(settings.controls) || settings.controls.length > 8 ||
          !settings.controls.every((c) => c && keys.includes(c.key) && typeof c.en === 'string' && typeof c.zh === 'string')) throw uiError('invalidManifest');
      const moduleFiles = [...files.keys()].filter((path) => modulePath.test(path));
      const assetFiles = [...files.keys()].filter((path) => spritePattern.test(path));
      const [entry, modules, images] = await Promise.all([
        read(entryV2).then(base64),
        Promise.all(moduleFiles.map(async (path) => [path, base64(await read(path))])),
        Promise.all(assetFiles.map(async (path) => [path.slice(7, -4), base64(await read(path))])),
      ]);
      rules = { objective: settings.objective };
      payload = () => ({ type: 'load', entry, modules, images, controls: settings.controls, appearance: appearance() });
    } else {
      let scene;
      try { scene = parse(await read('scene.json')); } catch (error) { if (error.code) throw error; throw uiError('sceneLoadFailed'); }
      if (validateScene(scene, [...files.keys()].filter((path) => spritePattern.test(path)))) throw uiError('sceneLoadFailed');
      const images = await Promise.all(spriteReferences(scene).map(async (path) => ({ path, bytes: await read(path) })));
      rules = scene.rules;
      payload = () => ({ type: 'load', sessionId, scene, images, ...appearance() });
      transfers = images.map(({ bytes }) => bytes);
    }
    options.signal.throwIfAborted();
    frame = document.createElement('iframe');
    bind(frame, 'title', () => t('gameScreen', { title: descriptor.title }));
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    const url = new URL(v2 ? '/v2/' : '/v1/', runtimeOrigin);
    if (!v2) url.hash = `${preferences.language}/${preferences.theme}`;
    frame.src = url.href;
    frame.addEventListener('load', () => {
      if (abort.signal.aborted) return;
      const channel = new MessageChannel();
      port = channel.port1;
      let ready = false, started = false, ended = false;
      port.onmessage = ({ data }) => {
        if (abort.signal.aborted || !data || (!v2 && data.sessionId !== sessionId)) return;
        if (v2 && data.type === 'connected') port.postMessage(payload());
        else if (data.type === 'ready' && !ready) {
          ready = true;
          player.ready();
          expectHeartbeat();
          onState('ready', undefined, rules);
        } else if (data.type === 'heartbeat' && ready) expectHeartbeat();
        else if (data.type === 'dismiss_expanded' && ready) player.dismiss();
        else if (data.type === 'started' && ready && !started) {
          started = true;
          if (playSession) onState('started');
        } else if (data.type === 'ended' && ready && started && (!playSession || !ended) && ['win','lose'].includes(data.result)) {
          ended = true;
          onState(data.result);
        } else if (data.type === 'error') fail(uiError('runtimeFailed'));
        else if (data.type === 'exit') { cleanup(); onState('closed'); }
      };
      frame.contentWindow.postMessage({ type: 'init', sessionId }, '*', [channel.port2]);
      if (!v2) port.postMessage(payload(), transfers);
      unsubscribe = preferences.subscribe(() => port.postMessage(v2 ? { type: 'appearance', appearance: appearance() } :
        { type: 'preferences', sessionId, ...appearance() }));
    }, { once: true });
    player = mountPlayer(container, frame, { v2, focusGame: () => port?.postMessage({ type: 'focus_game', sessionId }) });
    document.addEventListener('visibilitychange', onVisibility);
    expectHeartbeat();
  }
  load().catch((error) => {
    if (abort.signal.aborted) return;
    fail(options.signal.aborted ? uiError('runtimeTimedOut') : error);
  });
  return cleanup;
}
