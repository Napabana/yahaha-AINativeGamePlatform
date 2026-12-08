import { getJSON } from './preview-client.js';
import { uuid } from './scene-contract.js';
import { errorCopy, t, text } from './ui.js';
import { copy, describeFailure, node, requestOptions, showInputs, showProgress, taskApi, taskPath } from './task-recovery.js';

const $ = (id) => document.getElementById(id);
const page = new AbortController();
let owner;
let next;
let listRequest;
let selected;

function notice(error) {
  if (error.status === 401) {
    closeDetails();
    $('history-list').replaceChildren();
    location.replace('/auth');
  } else text($('history-notice'), () => errorCopy(error));
}
function closeDetails() {
  if (selected) {
    clearTimeout(selected.timer);
    selected.controller.abort();
    selected = undefined;
  }
  $('history-detail').hidden = true;
  $('history-inputs').replaceChildren();
  $('history-task-state').replaceChildren();
  $('history-events').replaceChildren();
}
function eventRow(event) {
  const { id, attempt, phase, role, tool, status, started_at, finished_at, code } = event;
  const elapsed = finished_at && Date.parse(finished_at) - Date.parse(started_at);
  const row = node('li');
  row.append(node('span', () => [
    `#${id}`, attempt && t('attempt', { count: attempt }), started_at, phase, role, tool, status,
    Number.isFinite(elapsed) && t('secondsShort', { seconds: (elapsed / 1000).toFixed(1) }), code,
  ].filter(Boolean).join(' · ')));
  if (event.diagnostic) {
    const disclosure = node('details');
    disclosure.append(node('summary', copy('Gateway diagnostics', '网关诊断')), node('pre', JSON.stringify(event.diagnostic, null, 2)));
    row.append(disclosure);
  }
  return row;
}
async function snapshot(selection) {
  if (selected !== selection || selection.loading || page.signal.aborted) return;
  clearTimeout(selection.timer);
  selection.loading = true;
  const { id, controller } = selection;
  const { signal } = controller;
  try {
    const task = await getJSON(`${taskApi}/${id}`, requestOptions(signal));
    if (signal.aborted) return;
    showProgress($('history-task-state'), task, { signal, onRetry: () => { void load(); return snapshot(selection); }, onError: notice });
    const open = $('history-open-task');
    open.href = task.result?.previewUrl ?? taskPath(id);
    text(open, task.result ? copy('Open preview', '打开预览') : copy('Open task', '打开任务'));
    const work = $('history-open-work');
    work.hidden = !task.result;
    if (task.result) work.href = `/works/${task.result.gameId}`;
    const active = task.status === 'running' || task.status === 'pending';
    if (!active && selection.wasActive) void load();
    selection.wasActive = active;
    if (active) selection.timer = setTimeout(() => void snapshot(selection), 2000);
    if ($('history-technical').open) void loadEvents(selection);
  } catch (error) {
    if (signal.aborted) return;
    if ([401, 404].includes(error.status)) closeDetails();
    else selection.timer = setTimeout(() => void snapshot(selection), 5000);
    notice(error);
  } finally { selection.loading = false; }
}
async function loadEvents(selection) {
  if (!selection || selection.loadingEvents) return;
  selection.loadingEvents = true;
  const { controller, id } = selection;
  try {
    const { events } = await getJSON(`${taskApi}/${id}/history`, requestOptions(controller.signal));
    if (!controller.signal.aborted && $('history-technical').open) $('history-events').replaceChildren(...events.map(eventRow));
  } catch (error) { if (!controller.signal.aborted) notice(error); }
  finally { selection.loadingEvents = false; }
}
async function details(id) {
  closeDetails();
  const selection = { id, controller: new AbortController() };
  selected = selection;
  const { signal } = selection.controller;
  try {
    const inputs = await getJSON(`${taskApi}/${id}/inputs`, requestOptions(signal));
    if (signal.aborted) return;
    showInputs($('history-inputs'), inputs, signal);
    $('history-task-id').textContent = id;
    $('history-technical').open = false;
    $('history-detail').hidden = false;
    await snapshot(selection);
  } catch (error) { if (!signal.aborted) notice(error); }
}
function item(task) {
  const row = node('li');
  row.dataset.taskId = task.id;
  row.dataset.status = task.status;
  const view = node('a', copy('View task details', '查看任务详情'));
  view.href = `/create/history?task=${task.id}`;
  view.addEventListener('click', (event) => {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (location.search !== `?task=${task.id}`) history.pushState(null, '', view.href);
    void details(task.id);
  });
  row.append(node('strong', () => `${t(`state.${task.status}`)} · ${t('attempt', { count: task.attempt })}`),
    node('p', `${task.createdAt} · ${task.id}`), view);
  if (task.error) row.append(node('p', () => describeFailure(task)));
  return row;
}
async function load(after) {
  listRequest?.abort();
  const controller = new AbortController();
  listRequest = controller;
  const signal = AbortSignal.any([controller.signal, page.signal]);
  const query = new URLSearchParams();
  if ($('history-status').value) query.set('status', $('history-status').value);
  if (after) query.set('after', after);
  $('history-more').disabled = true;
  text($('history-notice'), copy('Loading tasks…', '正在加载任务…'));
  try {
    const result = await getJSON(`${taskApi}?${query}`, requestOptions(signal));
    if (signal.aborted) return;
    const rows = result.items.map(item);
    if (after) $('history-list').append(...rows);
    else $('history-list').replaceChildren(...rows);
    next = result.nextCursor;
    $('history-more').hidden = !next;
    text($('history-notice'), rows.length || after ? '' : copy('No tasks match this filter.', '没有符合条件的任务。'));
  } catch (error) { if (!signal.aborted) notice(error); }
  finally { if (!signal.aborted) $('history-more').disabled = false; }
}
function restoreDetails() {
  const id = new URLSearchParams(location.search).get('task');
  if (id && uuid.test(id)) void details(id);
  else closeDetails();
}
function stop() {
  page.abort();
  closeDetails();
  $('history-list').replaceChildren();
}
text(document.querySelector('title'), copy('Task history | Yahaha', '任务记录 | Yahaha'));
text(document.querySelector('h1'), copy('Task history', '任务记录'));
text(document.querySelector('label[for="history-status"]'), copy('Status', '状态'));
for (const option of $('history-status').options) text(option, option.value ? `state.${option.value}` : copy('All', '全部'));
text($('history-refresh'), copy('Refresh', '刷新'));
text($('history-more'), copy('Load more', '加载更多'));
text($('history-technical').querySelector('summary'), copy('Technical timeline', '技术轨迹'));
text($('history-open-work'), copy('Manage versions in My Works', '在我的作品中管理版本'));
$('history-technical').addEventListener('toggle', () => { if ($('history-technical').open) void loadEvents(selected); });
$('history-status').addEventListener('change', () => void load());
$('history-refresh').addEventListener('click', () => { void load(); restoreDetails(); });
$('history-more').addEventListener('click', () => { if (next) void load(next); });
window.addEventListener('popstate', restoreDetails);
window.addEventListener('pagehide', stop);
window.addEventListener('pageshow', (event) => { if (event.persisted) location.reload(); });
window.addEventListener('storage', (event) => {
  if (event.key === 'yahaha-account-change') { stop(); location.reload(); }
});
window.addEventListener('focus', async () => {
  if (!owner || page.signal.aborted) return;
  try {
    const { user } = await getJSON('/api/v1/auth/me', requestOptions(page.signal));
    if (!page.signal.aborted && user.id !== owner) { stop(); location.reload(); }
  } catch (error) { if (!page.signal.aborted && error.status === 401) notice(error); }
});
(async () => {
  try {
    const { user } = await getJSON('/api/v1/auth/me', requestOptions(page.signal));
    if (page.signal.aborted) return;
    owner = user.id;
    restoreDetails();
    void load();
  } catch (error) { if (!page.signal.aborted) notice(error); }
})();
