import { checkedFetch, getJSON, openRuntime } from './preview-client.js';
import { uuid } from './scene-contract.js';
import { bind, errorCopy, t, text, uiError } from './ui.js';
import { copy, missingName, node, requestOptions, showInputs, showProgress, taskApi, taskPath } from './task-recovery.js';

const $ = (id) => document.getElementById(id);
const api = '/api/v1';
const page = new AbortController();
const { signal } = page;
const options = () => requestOptions(signal);
const [routeId, mode] = /^\/create\/tasks\/([^/]+)(?:\/(preview|edit))?$/.exec(location.pathname)?.slice(1) ?? [];
const taskId = uuid.test(routeId ?? '') ? routeId : null;
const editing = taskId && mode === 'edit';
const viewing = taskId && !editing;
const assets = [];
const groups = {
  render: { limit: 3, bytes: 5 * 1024 * 1024, input: $('files'), list: $('assets'),
    usage: copy('Role in the game (e.g. player sprite)', '游戏中的用途（例如玩家角色）') },
  rules: { limit: 1, bytes: 64 * 1024, accept: '.txt,.json',
    title: copy('Rules file · private', '规则文件 · 私密'),
    help: copy('One UTF-8 TXT or JSON file up to 64 KiB.', '一个 UTF-8 TXT 或 JSON 文件，最大 64 KiB。'),
    usage: copy('Role in planning (e.g. scoring and win conditions)', '规划中的用途（例如计分和获胜条件）') },
  footage: { limit: 1, bytes: 16 * 1024 * 1024, accept: '.mp4',
    title: copy('Reference footage · private', '参考视频 · 私密'),
    help: copy('One MP4 up to 10 seconds and 16 MiB. Sampled frames guide the design.', '一个最长 10 秒、最大 16 MiB 的 MP4。抽取的视频帧用于辅助设计。'),
    usage: copy('Role in planning (e.g. turning and camera motion)', '规划中的用途（例如转向和镜头运动）') },
};
for (const kind of ['rules', 'footage']) {
  const group = groups[kind];
  const help = node('small', group.help);
  const picker = node('div');
  const label = node('label', kind === 'rules' ? copy('Add rules', '添加规则') : copy('Add footage', '添加视频'));
  const input = node('input');
  const list = node('ul');
  picker.className = 'file-picker';
  list.className = 'assets';
  input.id = `${kind}-file`;
  input.type = 'file';
  input.accept = group.accept;
  help.id = `${kind}-help`;
  input.setAttribute('aria-describedby', help.id);
  label.htmlFor = input.id;
  label.className = 'file-label';
  picker.append(input, label);
  const fieldset = node('fieldset');
  fieldset.append(node('legend', group.title), help, picker, list);
  $('generate').before(fieldset);
  Object.assign(group, { input, list });
}
const mimes = { png: ['render','image/png'], jpg: ['render','image/jpeg'], jpeg: ['render','image/jpeg'],
  txt: ['rules','text/plain'], json: ['rules','application/json'], mp4: ['footage','video/mp4'] };
let owner;
let busy = true;
let result;
let timer;
let polling = false;
let delay = 1000;
let closeRuntime;
let previewRun = 0;
let submitRequest;
let publishKey;
let lastTask;
const json = (body, key) => ({ ...options(), method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(body) });

function set(id, message, error = false) {
  text($(id), message);
  $(id).toggleAttribute('data-error', error);
}
function stop() {
  page.abort();
  clearTimeout(timer);
  closePreview();
  $('studio').hidden = true;
}
function explain(error) {
  if ([401, 404].includes(error.status) && viewing) {
    stop();
    location.replace(error.status === 401 ? '/auth' : '/create/history');
  } else if (error.status === 401) {
    stop();
    location.replace('/auth');
  }
  return () => error.requestId ? t('requestDetail', { error: errorCopy(error), id: error.requestId }) : errorCopy(error);
}
function controls() {
  $('generate').disabled = busy || signal.aborted || assets.some(({ status }) => status !== 'ready');
  $('prompt').disabled = busy;
  for (const [kind, group] of Object.entries(groups)) {
    group.input.disabled = busy || assets.filter((asset) => asset.kind === kind).length >= group.limit;
    for (const input of group.list.querySelectorAll('button, input')) input.disabled = busy;
  }
}
function showAssetStatus(asset) {
  const status = asset.status === 'ready' ? 'uploaded' : asset.error ?? (asset.kind === 'footage'
    ? copy('Uploading and sampling frames…', '正在上传并抽取视频帧…') : 'uploading');
  text(asset.statusNode, status);
  asset.statusNode.toggleAttribute('data-error', asset.status === 'failed');
  asset.retryNode.hidden = asset.status !== 'failed';
}
function renderAssets() {
  for (const [kind, group] of Object.entries(groups)) group.list.replaceChildren(...assets.filter((asset) => asset.kind === kind).map((asset) => {
    const line = node('li');
    const status = node('p');
    status.setAttribute('role', 'status');
    const label = node('label');
    const usage = node('input');
    usage.required = true;
    usage.maxLength = 120;
    usage.value = asset.usage;
    bind(usage, 'placeholder', group.usage);
    usage.addEventListener('input', () => { asset.usage = usage.value; });
    const retry = node('button', copy('Retry upload', '重试上传'));
    retry.type = 'button';
    retry.className = 'link';
    retry.addEventListener('click', () => { usage.focus(); void upload(asset); });
    const remove = node('button');
    remove.type = 'button';
    remove.className = 'link';
    text(remove, kind === 'render' ? 'removeImage' : copy('Remove file', '移除文件'));
    remove.addEventListener('click', () => {
      asset.controller?.abort();
      assets.splice(assets.indexOf(asset), 1);
      renderAssets();
      (group.list.querySelector('input') ?? group.input).focus();
    });
    label.append(node('span', group.usage), usage);
    line.append(node('strong', asset.file?.name ?? asset.filename ?? missingName), status, label, retry, remove);
    Object.assign(asset, { statusNode: status, retryNode: retry });
    showAssetStatus(asset);
    return line;
  }));
  controls();
}
async function upload(asset) {
  const { file, mime } = asset;
  const controller = new AbortController();
  const uploadSignal = AbortSignal.any([signal, controller.signal]);
  Object.assign(asset, { controller, status: 'uploading', error: null });
  showAssetStatus(asset);
  controls();
  try {
    if (!asset.sha256) {
      const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      asset.sha256 = [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    }
    uploadSignal.throwIfAborted();
    asset.key ??= crypto.randomUUID();
    const { artifactId, uploadUrl } = await getJSON(`${api}/uploads`, {
      ...json({ filename: file.name, mimeType: mime, size: file.size, sha256: asset.sha256 }, asset.key), signal: uploadSignal,
    });
    if (uploadUrl !== `${api}/uploads/${artifactId}/content`) throw uiError('invalidUploadAddress');
    await checkedFetch(uploadUrl, { method: 'PUT', headers: { 'Content-Type': mime }, body: file, signal: uploadSignal });
    await getJSON(`${api}/uploads/${artifactId}/complete`, { method: 'POST', signal: uploadSignal });
    uploadSignal.throwIfAborted();
    Object.assign(asset, { artifactId, status: 'ready' });
  } catch (error) {
    if (uploadSignal.aborted) return;
    if (error.status === 404) asset.key = undefined;
    Object.assign(asset, { status: 'failed', error: explain(error) });
  } finally {
    if (!uploadSignal.aborted) { showAssetStatus(asset); controls(); }
  }
}
for (const [kind, group] of Object.entries(groups)) group.input.addEventListener('change', () => {
  const selected = [...group.input.files];
  group.input.value = '';
  const candidates = selected.map((file) => ({ file, type: mimes[/\.([a-z0-9]+)$/i.exec(file.name)?.[1]?.toLowerCase()] }));
  if (candidates.length + assets.filter((asset) => asset.kind === kind).length > group.limit ||
      candidates.some(({ file, type }) => type?.[0] !== kind || !file.size || file.size > group.bytes)) {
    set('form-status', kind === 'render' ? 'imageSelection' : group.help, true);
    return;
  }
  set('form-status', '');
  const added = candidates.map(({ file, type }) => ({ file, kind, mime: type[1], usage: '', status: 'uploading' }));
  assets.push(...added);
  renderAssets();
  for (const asset of added) void upload(asset);
});

async function loadSteps() {
  try {
    const { steps } = await getJSON(`${taskApi}/${taskId}/steps`, options());
    if (signal.aborted || !$('technical').open) return;
    $('steps').replaceChildren(...steps.map((step) => {
      const item = node('li');
      item.append(node('strong', () => `${t('attempt', { count: step.runAttempt })} · ${t(`role.${step.role}`)} · ${t(`state.${step.status}`)}`),
        node('p', step.summary ?? ''), node('small', step.errorCode ?? ''));
      return item;
    }));
  } catch (error) { if (!signal.aborted) set('detail-error', explain(error), true); }
}
$('technical').addEventListener('toggle', () => { if ($('technical').open) void loadSteps(); });
function showPublished(playUrl) {
  set('publish-status', 'published');
  $('published-game').href = playUrl;
  $('published-game').hidden = false;
  $('publish').disabled = true;
}
async function restorePublishedLink(descriptor) {
  try {
    const { gameId, versionId } = descriptor;
    const current = await getJSON(`${api}/games/${gameId}/play`, { ...options(), credentials: 'omit' });
    if (!signal.aborted && current.versionId === versionId) showPublished(`/play/${gameId}`);
  } catch { /* Drafts have no public descriptor. */ }
}
async function poll() {
  if (polling || signal.aborted) return;
  clearTimeout(timer);
  polling = true;
  try {
    const task = await getJSON(`${taskApi}/${taskId}`, options());
    if (signal.aborted) return;
    delay = 1000;
    set('detail-error', '');
    showProgress($('task-status'), task, { signal, onRetry: poll, onError: (error) => set('detail-error', explain(error), true) });
    if ($('technical').open && lastTask?.updatedAt !== task.updatedAt) void loadSteps();
    lastTask = task;
    if (task.result && !result) {
      const descriptor = await getJSON(`${taskApi}/${taskId}/preview`, options());
      if (signal.aborted) return;
      result = descriptor;
      publishKey = crypto.randomUUID();
      $('game-title').textContent = descriptor.title;
      $('manage-versions').href = `/works/${descriptor.gameId}`;
      $('version').hidden = false;
      $('publish').disabled = false;
      if (mode === 'preview') $('preview').click();
      void restorePublishedLink(descriptor);
    }
    if (task.status === 'pending' || task.status === 'running') timer = setTimeout(poll, delay);
  } catch (error) {
    if (signal.aborted) return;
    set('detail-error', explain(error), true);
    if (!signal.aborted) {
      delay = Math.min(10_000, delay * 2);
      timer = setTimeout(poll, delay);
    }
  } finally { polling = false; }
}
function closePreview() {
  previewRun++;
  closeRuntime?.();
  closeRuntime = undefined;
  $('exit').hidden = true;
  $('preview').disabled = false;
  set('preview-status', '');
}
$('brief').addEventListener('submit', async (event) => {
  event.preventDefault();
  if ($('generate').disabled || signal.aborted) return;
  const attachment = ({ artifactId, usage }) => ({ artifactId, usage: usage.trim() });
  const references = assets.filter(({ kind }) => kind !== 'render').map(attachment);
  const body = { prompt: $('prompt').value.trim(), assets: assets.filter(({ kind }) => kind === 'render').map(attachment),
    ...(references.length && { references }), ...(editing && { sourceTaskId: taskId }) };
  const snapshot = JSON.stringify(body);
  if (submitRequest?.snapshot !== snapshot) submitRequest = { snapshot, key: crypto.randomUUID() };
  busy = true;
  controls();
  set('form-status', 'submitting');
  let navigating = false;
  try {
    const created = await getJSON(taskApi, json(body, submitRequest.key));
    if (signal.aborted) return;
    navigating = true;
    location.assign(taskPath(created.taskId));
  } catch (error) { if (!signal.aborted) set('form-status', explain(error), true); }
  finally { if (!signal.aborted && !navigating) { busy = false; controls(); } }
});
$('refresh').addEventListener('click', poll);
$('preview').addEventListener('click', async () => {
  if (!result || signal.aborted) return;
  closePreview();
  const run = previewRun;
  $('preview').disabled = true;
  set('preview-status', 'verifying');
  try {
    const { runtimeOrigin } = await getJSON('/create/runtime-config.json', options());
    if (signal.aborted || previewRun !== run) return;
    $('exit').hidden = false;
    closeRuntime = openRuntime({ descriptor: result, runtimeOrigin, container: $('screen'), onState(state, error) {
      if (signal.aborted || previewRun !== run) return;
      if (state === 'error' || state === 'closed') {
        closePreview();
        if (document.activeElement === document.body) $('preview').focus();
      }
      if (state === 'ready' && document.activeElement === document.body) $('screen').querySelector('iframe')?.focus();
      const status = { ready: 'previewRunning', win: 'previewWin', lose: 'gameOver', closed: 'previewClosed' };
      set('preview-status', error ? () => errorCopy(error, 'runtimeOpenFailed') : status[state] ?? '', state === 'error');
    } });
  } catch (error) {
    if (signal.aborted || previewRun !== run) return;
    closePreview();
    set('preview-status', explain(error), true);
  }
});
$('exit').addEventListener('click', () => { closePreview(); $('preview').focus(); });
$('publish').addEventListener('click', async () => {
  if (!result || signal.aborted) return;
  const { gameId, versionId } = result;
  $('publish').disabled = true;
  set('publish-status', 'publishing');
  try {
    const { playUrl } = await getJSON(`${api}/games/${gameId}/publish`, json({ versionId }, publishKey));
    if (signal.aborted) return;
    if (playUrl !== `/play/${gameId}`) throw uiError('publishLinkFailed');
    showPublished(playUrl);
  } catch (error) {
    if (!signal.aborted && $('published-game').hidden) {
      set('publish-status', explain(error), true);
      $('publish').disabled = false;
    }
  }
});
window.addEventListener('pagehide', stop);
window.addEventListener('pageshow', (event) => { if (event.persisted) location.reload(); });
window.addEventListener('storage', (event) => {
  if (event.key === 'yahaha-account-change') { stop(); location.reload(); }
});
window.addEventListener('focus', async () => {
  if (!owner || signal.aborted) return;
  try {
    const { user } = await getJSON(`${api}/auth/me`, options());
    if (!signal.aborted && user.id !== owner) { stop(); location.reload(); }
  } catch (error) { if (!signal.aborted && error.status === 401) explain(error); }
});
(async () => {
  $('brief').reset();
  controls();
  $('editor').hidden = Boolean(viewing);
  $('workbench').classList.toggle('task-detail', Boolean(viewing));
  $('stage').hidden = !viewing;
  $('original-inputs').hidden = !taskId;
  $('refresh').hidden = !viewing;
  if (viewing) text($('page-title'), copy('Generation task', '生成任务'));
  if (editing) text($('page-title'), copy('Edit generation inputs', '修改生成输入'));
  try {
    const { user } = await getJSON(`${api}/auth/me`, options());
    if (signal.aborted) return;
    owner = user.id;
    $('creator').textContent = user.displayName;
    if (taskId) {
      const inputs = await getJSON(`${taskApi}/${taskId}/inputs`, options());
      if (signal.aborted) return;
      showInputs($('original-inputs'), inputs, signal);
      if (editing) {
        $('prompt').value = [inputs.prompt, inputs.revision?.instruction].filter(Boolean).join('\n\n');
        assets.push(...inputs.attachments.filter(({ reusable }) => reusable).map((attachment) => ({ ...attachment, status: 'ready' })));
      }
    }
    busy = false;
    renderAssets();
    if (viewing) void poll();
  } catch (error) {
    if (!signal.aborted) set(viewing ? 'detail-error' : 'form-status', explain(error), true);
  }
})();
