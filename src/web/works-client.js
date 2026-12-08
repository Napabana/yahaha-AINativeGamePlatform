import { checkedFetch, getJSON, openRuntime } from './preview-client.js';
import { errorCopy, preferences, text } from './ui.js';

const $ = (id) => document.getElementById(id);
const api = '/api/v1';
const owner = `${api}/owner/games`;
const [, route, gameId, mode, versionId] = location.pathname.split('/');
const remix = route === 'remix';
const root = $('work-content');
const liveCopy = (en, zh) => () => preferences.language === 'zh-CN' ? zh : en;
const works = liveCopy('My Works', '我的作品');
const selectedCopy = liveCopy('Selected for restoration', '上次归档的版本');
let closeRuntime;
let busy = false;
let pending;

function element(tag, copy) {
  const node = document.createElement(tag);
  if (copy) typeof copy === 'function' ? text(node, copy) : node.textContent = copy;
  return node;
}
function link(href, copy) {
  const node = element('a', copy);
  node.href = href;
  return node;
}
function button(copy, action) {
  const node = element('button', copy);
  node.type = 'button';
  node.addEventListener('click', () => void run(node, action));
  return node;
}
function panel(...nodes) {
  const node = element('article');
  node.className = 'panel';
  node.append(...nodes);
  return node;
}
function actions(...nodes) {
  const node = element('div');
  node.className = 'actions';
  node.append(...nodes);
  return node;
}
function status(copy, error = false) {
  text($('status'), copy);
  $('status').toggleAttribute('data-error', error);
}
async function run(control, action) {
  if (busy) return;
  busy = true;
  control.disabled = true;
  status('');
  try { await action(); }
  catch (error) {
    if (error.status === 401) location.assign('/auth');
    if (error.code === 'VERSION_CONFLICT') {
      status(liveCopy('The work changed. Reload to see the current versions.', '作品已更新。请刷新页面后重新选择版本。'), true);
    } else status(() => errorCopy(error), true);
  } finally { busy = false; control.disabled = false; }
}
function requestOptions(body, key = crypto.randomUUID()) {
  return { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(body) };
}
async function post(url, body) {
  const snapshot = JSON.stringify([url, body]);
  if (pending?.snapshot !== snapshot) pending = { snapshot, key: crypto.randomUUID() };
  const result = await getJSON(url, requestOptions(body, pending.key));
  pending = undefined;
  return result;
}
function confirmation(title, detail, label, action) {
  const dialog = element('dialog');
  const heading = element('h2', title);
  heading.id = 'confirm-heading';
  dialog.setAttribute('aria-labelledby', heading.id);
  const cancel = button(liveCopy('Cancel', '取消'), () => dialog.close());
  dialog.append(heading, element('p', detail), actions(cancel, button(label, async () => {
    await action();
    dialog.close();
  })));
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.querySelector('main').append(dialog);
  dialog.showModal();
  cancel.focus();
}
const gameState = (state) => ({ published: liveCopy('Live', '已发布'), draft: liveCopy('Draft', '草稿'), archived: liveCopy('Archived', '已归档') })[state];
const versionName = (n, title) => liveCopy(`Version ${n} · ${title}`, `版本 ${n} · ${title}`);
const moreCopy = liveCopy('Load more', '加载更多');

async function list(after) {
  const data = await getJSON(`${owner}${after ? `?after=${encodeURIComponent(after)}` : ''}`);
  if (!after) root.replaceChildren();
  for (const game of data.items) root.append(panel(element('h2'), element('p', gameState(game.status))));
  data.items.forEach((game, index) => {
    const cards = root.querySelectorAll('article');
    cards[cards.length - data.items.length + index].firstChild.append(link(`/works/${game.id}`, game.title));
  });
  if (!after && !data.items.length) root.append(element('p', liveCopy('Your generated games will appear here.', '生成的游戏会显示在这里。')));
  if (data.nextCursor) {
    const more = button(moreCopy, async () => { await list(data.nextCursor); more.remove(); });
    root.append(more);
  }
}

async function details(before) {
  const url = `${owner}/${gameId}`;
  const game = await getJSON(`${url}${before ? `?before=${before}` : ''}`);
  $('work-title').textContent = game.title;
  const refresh = async (path, body) => {
    await post(path, body);
    await details();
    $('work-title').focus();
  };
  const archived = game.status === 'archived';
  if (!before) {
    const toolbar = actions();
    if (game.currentVersionId) toolbar.append(link(`/play/${gameId}`, liveCopy('Play live version', '试玩已发布版本')));
    if (!archived) {
      const archive = liveCopy('Archive work', '归档作品');
      toolbar.append(button(archive, () => confirmation(archive,
        liveCopy('This removes the game from the library and disables its public links. You can restore a version from this page.', '这会将游戏移出游戏库，并停用公开链接。你可以在此页面恢复任一完整版本。'), archive,
        () => refresh(`${url}/archive`, { confirm: true, revision: game.revision }))));
      toolbar.append(button(game.remixAllowed ? liveCopy('Disable Remix', '关闭混编') : liveCopy('Allow Remix', '允许混编'),
        () => refresh(`${url}/remix-permission`, { allowed: !game.remixAllowed, revision: game.revision })));
    }
    root.replaceChildren(panel(element('p', gameState(game.status)), toolbar));
    if (game.events.length) {
      const eventList = element('ul');
      const labels = { archive: liveCopy('Archived', '已归档'), restore: liveCopy('Restored', '已恢复'), publish: liveCopy('Published', '已发布'),
        'remix-permission': liveCopy('Remix permission changed', '已更改混编权限') };
      for (const event of game.events) {
        const name = labels[event.phase] ?? (() => event.phase);
        eventList.append(element('li', () => `${name()} · ${new Date(event.at).toLocaleString(preferences.language)}`));
      }
      const audit = element('details');
      audit.append(element('summary', liveCopy('Activity', '操作记录')), eventList);
      root.append(audit);
    }
  }
  for (const version of game.versions) {
    const current = game.currentVersionId === version.id;
    const controls = actions(link(version.previewUrl, liveCopy('Preview', '预览')));
    if (version.canEdit && !archived) controls.append(link(`/works/${gameId}/edit/${version.id}`, liveCopy('Edit a new draft', '编辑为新草稿')));
    if (version.taskId) controls.append(link(`/create/history?task=${version.taskId}`, liveCopy('Generation history', '生成记录')));
    if (!current) {
      const label = archived ? liveCopy('Restore this version', '恢复此版本') : game.currentVersionId ? liveCopy('Switch live version', '切换已发布版本') : liveCopy('Publish this version', '发布此版本');
      controls.append(button(label, () => confirmation(label, versionName(version.number, version.title), label, () => archived ?
        refresh(`${url}/restore`, { versionId: version.id, revision: game.revision }) :
        refresh(`${api}/games/${gameId}/publish`, { versionId: version.id, expectedVersionId: game.currentVersionId, revision: game.revision }))));
    }
    const card = panel(element('h2', versionName(version.number, version.title)), controls);
    if (current) card.prepend(element('small', gameState('published')));
    if (archived && version.id === game.archivedVersionId) card.prepend(element('small', selectedCopy));
    if (version.provenance) {
      const { kind, gameId: sourceGame, versionId: sourceVersion, instruction } = version.provenance;
      const origin = kind === 'remix' ? liveCopy('Remix of', '混编来源') : liveCopy('Edited from', '编辑自');
      card.append(element('p', () => `${origin()} ${sourceGame} / ${sourceVersion}`), element('p', instruction));
    }
    root.append(card);
  }
  if (game.nextBefore) {
    const more = button(moreCopy, async () => { await details(game.nextBefore); more.remove(); });
    root.append(more);
  }
}

function field(copy, control) {
  const label = element('label');
  label.append(element('span', copy), control);
  return label;
}
function textarea(value, min, max) {
  const input = element('textarea');
  Object.assign(input, { value, minLength: min, maxLength: max, required: true, rows: 4 });
  return input;
}
const types = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', txt: 'text/plain', json: 'application/json', mp4: 'video/mp4' };
async function upload(file) {
  const mime = types[file.name.split('.').at(-1).toLowerCase()];
  if (!mime) throw new Error('UNSUPPORTED_MEDIA');
  const bytes = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  const sha256 = Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, '0')).join('');
  const reservation = await getJSON(`${api}/uploads`, requestOptions({ filename: file.name, mimeType: mime, size: file.size, sha256 }));
  const path = `${api}/uploads/${reservation.artifactId}/content`;
  await checkedFetch(path, { method: 'PUT', headers: { 'Content-Type': mime }, body: file });
  await getJSON(`${api}/uploads/${reservation.artifactId}/complete`, { method: 'POST' });
  return reservation.artifactId;
}
const instructionLabel = liveCopy('Edit instruction', '修改指令');
function attachmentGroup(label, accept, inputs, max) {
  const group = element('div');
  const initial = [];
  const add = () => {
    if (initial.length >= max) return;
    row({ artifactId: null, usage: '' });
  };
  const addButton = button(label, add);
  function row(input) {
    const view = element('div');
    const use = element('input');
    Object.assign(use, { required: true, value: input.usage, maxLength: 120 });
    const file = element('input');
    Object.assign(file, { type: 'file', accept, required: !input.artifactId });
    const state = { ...input, use, file };
    initial.push(state);
    file.addEventListener('change', () => { state.uploaded = undefined; });
    if (input.artifactId) view.append(element('small', input.artifactId));
    view.append(field(liveCopy('Purpose', '用途'), use), field(input.artifactId ? liveCopy('Replace file', '替换文件') : label, file),
      button(liveCopy('Remove', '移除'), () => {
        initial.splice(initial.indexOf(state), 1);
        view.remove();
        addButton.hidden = false;
      }));
    group.insertBefore(view, addButton);
    addButton.hidden = initial.length >= max;
  }
  group.append(addButton);
  for (const input of inputs) row(input);
  return { group, async values() {
    const values = [];
    for (const state of initial) {
      const file = state.file.files[0];
      if (file && !state.uploaded) state.uploaded = await upload(file);
      values.push({ artifactId: state.uploaded ?? state.artifactId, usage: state.use.value.trim() });
    }
    return values;
  } };
}
async function editor() {
  const form = element('form');
  const instruction = textarea('', 1, 1000);
  const submit = element('button', remix ? liveCopy('Generate Remix draft', '生成混编草稿') : liveCopy('Generate new draft', '生成新草稿'));
  submit.type = 'submit';
  let url, body;
  if (remix) {
    url = `${api}/games/${gameId}/remix`;
    const source = await getJSON(`${url}/source`);
    $('work-title').textContent = source.title;
    form.append(link(`/play/${gameId}`, liveCopy('Play source version', '试玩来源游戏')));
    body = async () => ({ versionId: source.versionId, instruction: instruction.value.trim() });
  } else {
    url = `${owner}/${gameId}/edit`;
    const original = await getJSON(`${owner}/${gameId}/versions/${versionId}/input`);
    text($('work-title'), liveCopy('Edit a new draft', '编辑为新草稿'));
    const prompt = textarea(original.prompt, 5, 2000);
    const assets = attachmentGroup(liveCopy('Add rendering image', '添加渲染图片'), 'image/png,image/jpeg', original.assets, 3);
    const references = attachmentGroup(liveCopy('Add private reference', '添加私密参考资料'), '.txt,.json,.mp4', original.references, 2);
    form.append(link(`/works/${gameId}`, works), field(liveCopy('Source prompt', '来源提示词'), prompt), assets.group, references.group);
    body = async () => ({ versionId, prompt: prompt.value.trim(), instruction: instruction.value.trim(),
      assets: await assets.values(), references: await references.values() });
  }
  form.append(field(remix ? liveCopy('Remix instruction', '混编指令') : instructionLabel, instruction), submit);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void run(submit, async () => {
      status(liveCopy('Submitting draft…', '正在提交草稿…'));
      const task = await post(url, await body());
      location.assign(`/create/tasks/${task.taskId}/preview`);
    });
  });
  root.append(panel(form));
}
async function preview() {
  const descriptor = await getJSON(`${owner}/${gameId}/versions/${versionId}/preview`);
  $('work-title').textContent = descriptor.title;
  root.append(actions(link(`/works/${gameId}`, works)));
  const { runtimeOrigin } = await getJSON('/runtime-config.json');
  closeRuntime = openRuntime({ descriptor, runtimeOrigin, container: $('screen'), onState(state, error) {
    const copies = { ready: 'previewRunning', win: 'previewWin', lose: 'gameOver', closed: 'previewClosed' };
    status(error ? () => errorCopy(error, 'runtimeOpenFailed') : copies[state] ?? '', Boolean(error));
  } });
}
text($('works-back'), works);
text($('history-link'), liveCopy('Task history', '任务记录'));
text($('work-title'), works);
text(document.querySelector('title'), () => `${works()} | Yahaha`);
window.addEventListener('pagehide', () => closeRuntime?.());
window.addEventListener('pageshow', (event) => { if (event.persisted) location.reload(); });
void run($('works-back'), () => remix || mode === 'edit' ? editor() : mode === 'versions' ? preview() : gameId ? details() : list());
