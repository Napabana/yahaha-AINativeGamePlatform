import { getJSON } from './preview-client.js';
import { errorCopy, preferences, t, text } from './ui.js';

export const copy = (en, zh) => () => preferences.language === 'zh-CN' ? zh : en;
export const taskApi = '/api/v1/tasks';
export const taskPath = (id) => `/create/tasks/${id}`;
export const missingName = copy('Original filename was not saved', '未保存原文件名');
const phases = {
  perception: copy('Reading attachments', '识别素材'), planning: copy('Planning gameplay', '规划玩法'),
  coverage: copy('Checking requirements', '检查需求覆盖'), coding: copy('Writing the game', '编写游戏'),
  playtest: copy('Playtesting', '试玩'), repair: copy('Repairing the game', '修复游戏'), packaging: copy('Packaging', '打包'),
};
const kinds = { render: copy('Image', '图片'), rules: copy('Rules document', '规则文档'), footage: copy('Video reference', '参考视频') };
const reasons = {
  limit: copy('This task has reached its retry limit. Edit the input to start a new task.', '此任务已达到重试上限。可以修改输入并创建新任务。'),
  checkpoint: copy('Saved progress could not be verified. You can start again with the original input.', '无法验证已保存的进度。可以用原输入重新生成。'),
  unsupported: copy('This failure cannot resume. Edit the input to start a new task.', '此失败无法续跑。可以修改输入并创建新任务。'),
};
const riskyCopy = copy('The previous model request may have completed. Another request may incur an additional charge. Retry?', '上次模型请求可能已完成。重新请求可能产生额外费用。要重试吗？');
export function node(tag, value) {
  const element = document.createElement(tag);
  if (typeof value === 'function') text(element, value);
  else if (value !== undefined) element.textContent = value;
  return element;
}
export const requestOptions = (signal) => ({ signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) });

export function describeFailure(task) {
  if (task.error?.code === 'PLAN_INVALID') return task.phase === 'coverage'
    ? copy('The requirement check did not approve the plan.', '规划未通过原始需求覆盖检查。')()
    : copy('The plan could not be used to build and test the game.', '系统未能得到可用于编写和试玩检查的规划。')();
  if (task.error?.code === 'QA_REQUEST_INVALID') {
    const rejected = copy('The playtest service rejected the game package before playtesting began.', '试玩服务在开始试玩前拒绝了游戏包。')();
    const guidance = copy('You can retry from the failed step once the playtest environment is fixed.', '试玩环境修复后，可以从失败步骤重试。')();
    return task.canRetry ? `${rejected} ${guidance}` : rejected;
  }
  return errorCopy(task.error);
}

function planningDetails({ missingItems, rejections }) {
  const children = [];
  if (missingItems.length) {
    const list = node('ul');
    for (const { requirement, repair } of missingItems) {
      const item = node('li');
      if (requirement) item.append(node('strong', requirement), ' — ');
      item.append(node('span', repair));
      list.append(item);
    }
    children.push(node('h3', copy('Missing requirements', '未覆盖的需求')), list);
  }
  if (rejections.length) {
    const list = node('ul');
    for (const { stage, reasons } of rejections) {
      for (const { path, reason } of reasons) {
        const item = node('li');
        item.append(node('code', `${stage} · ${path}`), ' — ', node('span', reason));
        list.append(item);
      }
    }
    children.push(node('h3', copy('Why the plan was rejected', '规划被拒绝的原因')), list);
  }
  return children;
}

export function showProgress(container, task, { onRetry, onError, signal }) {
  const title = node('strong', () => [t(`state.${task.status}`), phases[task.phase]?.()].filter(Boolean).join(' · '));
  const duration = (ms) => t('secondsShort', { seconds: (ms / 1000).toFixed(1) });
  const timing = node('p', () => [
    task.elapsedMs != null && `${copy('Total', '总耗时')()} ${duration(task.elapsedMs)}`,
    task.stageElapsedMs != null && `${copy('Stage', '阶段耗时')()} ${duration(task.stageElapsedMs)}`,
    t('attempt', { count: task.attempt }),
    task.manualRetries > 0 && `${copy('Retries requested', '已请求重试')()} ${task.manualRetries}/${task.maxManualRetries}`,
  ].filter(Boolean).join(' · '));
  timing.className = 'task-timing';
  const children = [title, timing];
  if (task.status === 'pending' && task.manualRetries) children.push(node('p', copy('Retry queued.', '重试正在排队。')));
  if (task.status === 'failed') {
    title.dataset.error = '';
    if (task.error) children.push(node('p', () => describeFailure(task)));
    if (task.planningFailure) children.push(...planningDetails(task.planningFailure));
    else for (const evidence of task.evidence ?? []) {
      const explanation = { touch: copy('A touch replay step was missing.', '规划缺少触控回放步骤。'),
        win: copy('A replay that wins using player input was missing.', '规划缺少通过玩家操作获胜的回放。') }[evidence];
      if (explanation) children.push(node('p', explanation));
    }
    const actions = node('div');
    actions.className = 'actions recovery-actions';
    if (task.canRetry) {
      const button = node('button', copy('Retry from failed step', '从失败步骤重试'));
      button.type = 'button';
      button.id = 'retry-step';
      button.addEventListener('click', async () => {
        if (button.disabled || signal.aborted || (task.retryMayCharge && !window.confirm(riskyCopy()))) return;
        button.disabled = true;
        try {
          await getJSON(`${taskApi}/${task.id}/retry`, { ...requestOptions(signal), method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ attempt: task.attempt, reason: task.retryMayCharge ? 'RETRY_UNCERTAIN' : 'SERVICE_RESTORED' }) });
          if (!signal.aborted) await onRetry();
        } catch (error) {
          if (!signal.aborted) { onError(error); button.disabled = false; }
        }
      });
      actions.append(button);
    } else if (reasons[task.retryUnavailable]) children.push(node('p', reasons[task.retryUnavailable]));
    const edit = node('a', copy('Edit inputs and regenerate', '修改输入后重新生成'));
    edit.id = 'edit-inputs';
    edit.href = `${taskPath(task.id)}/edit`;
    actions.append(edit);
    children.push(actions);
  }
  container.replaceChildren(...children);
}

function attachmentRow(attachment, signal) {
  const { kind, usage, filename, size, mimeType, previewUrl } = attachment;
  const row = node('li');
  row.append(node('strong', filename ?? missingName), node('p', () => [kinds[kind]?.(), mimeType,
    Number.isFinite(size) && `${new Intl.NumberFormat(preferences.language).format(size)} ${copy('bytes', '字节')()}`].filter(Boolean).join(' · ')),
  node('p', () => `${copy('Use', '用途')()} ${usage}`));
  const unavailable = copy('This private preview is unavailable.', '此私有预览暂不可用。');
  if (!previewUrl) row.append(node('p', unavailable));
  else if (kind === 'render') {
    const image = node('img');
    image.className = 'input-thumbnail';
    image.alt = filename ?? usage;
    image.addEventListener('error', () => { image.replaceWith(node('p', unavailable)); }, { once: true });
    image.src = previewUrl;
    row.append(image);
  } else {
    const details = node('details');
    details.append(node('summary', kind === 'rules' ? copy('Read rules', '查看规则') : copy('View sampled frames', '查看视频采样帧')));
    if (kind === 'footage') details.append(node('p', copy('Only sampled frames were retained.', '仅保存了视频采样帧。')));
    const content = node('div');
    details.append(content);
    let loading = false;
    let loaded = false;
    details.addEventListener('toggle', async () => {
      if (!details.open || loading || loaded || signal.aborted) return;
      loading = true;
      text(content, copy('Loading…', '正在加载…'));
      try {
        const value = await getJSON(previewUrl, requestOptions(signal));
        if (signal.aborted) return;
        const children = kind === 'rules' ? [node('pre', value.text)] : value.frames.map(({ atMs, jpeg }) => {
          const figure = node('figure');
          const image = node('img');
          image.alt = usage;
          image.className = 'input-thumbnail';
          image.src = `data:image/jpeg;base64,${jpeg}`;
          figure.append(image, node('figcaption', () => t('secondsShort', { seconds: (atMs / 1000).toFixed(2) })));
          return figure;
        });
        text(content, '');
        content.replaceChildren(...children);
        loaded = true;
      } catch { if (!signal.aborted) text(content, unavailable); }
      finally { loading = false; }
    });
    row.append(details);
  }
  return row;
}

export function showInputs(container, inputs, signal) {
  const heading = node('h2', copy('Original inputs', '原始输入'));
  const brief = node('p', inputs.prompt ?? copy('The original brief was not saved.', '未保存原始创意。'));
  brief.className = 'input-brief';
  const content = [heading, brief];
  if (inputs.revision?.instruction) content.push(node('h3', copy('Additional instruction', '附加要求')), node('p', inputs.revision.instruction));
  if (inputs.sourceTaskId) {
    const source = node('a', copy('View source task', '查看来源任务'));
    source.href = taskPath(inputs.sourceTaskId);
    content.push(source);
  }
  if (inputs.attachments.length) {
    const list = node('ul');
    list.className = 'assets';
    list.append(...inputs.attachments.map((attachment) => attachmentRow(attachment, signal)));
    content.push(list);
  } else content.push(node('p', copy('No attachments are recorded for this task.', '此任务没有已保存的附件记录。')));
  container.replaceChildren(...content);
}
