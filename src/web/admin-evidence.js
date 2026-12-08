import { getJSON } from './preview-client.js';
import { errorCopy, preferences } from './ui.js';
import { uuid } from './scene-contract.js';

const region = document.getElementById('admin-evidence');
const content = document.getElementById('content');
const api = '/api/v1/admin';
const L = (en, zh) => preferences.language === 'zh-CN' ? zh : en;
function el(tag, children = [], props = {}) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}
const unavailable = () => L('Unavailable in retained evidence', '留存证据中无此数据');
const print = (value) => el('pre', [JSON.stringify(value, null, 2)]);
const label = (text, control) => el('label', [el('span', [text]), control], { className: 'field' });
const fold = (title, ...children) => el('details', [el('summary', [title]), ...children]);
const action = (title, click) => el('button', [title], { type: 'button', onclick: click });
const meta = (value) => value ? `${value.bytes} B · SHA-256 ${value.sha256}` : unavailable();
const dashboard = (params) => `/admin?${new URLSearchParams(params)}`;
function guarded(box, control, status, run) {
  return async (event) => {
    event?.preventDefault();
    if (control.disabled) return;
    control.disabled = true;
    status.textContent = L('Loading…', '正在加载…');
    try { await run(); if (box.isConnected) status.textContent = ''; }
    catch (error) { if (box.isConnected) status.textContent = errorCopy(error); }
    finally { control.disabled = false; }
  };
}

function comparisonResults(data) {
  const side = (title, record) => el('div', [el('h4', [title]),
    el('p', [`${L('Attempt', '尝试')} ${record.attempt} · #${record.id} · ${record.status}${record.error ? ` · ${record.error}` : ''}`]),
    ...(record.missing.length ? [el('p', [`${L('Unavailable in retained evidence', '留存证据缺失')} · ${record.missing.join(', ')}`])] : []),
    ...(record.failure ? [print(record.failure)] : []),
  ]);
  const before = L('Before', '之前');
  const after = L('After', '之后');
  const diff = (value, marker) => !value ? el('p', [unavailable()]) : el('pre', [value.lines.map(({ line, changed, text }) =>
    `${changed ? marker : ' '} ${line}  ${text}`).join('\n') + (value.truncated ? '\n…' : '')]);
  const changes = { added: L('Added','新增'), changed: L('Changed','修改'), removed: L('Removed','移除'),
    unchanged: L('Unchanged','不变'), unknown: L('Unknown','未知') };
  const modules = data.modules.map((item) => {
    const text = item.text?.withheld ? [el('p', [L('Source excerpt withheld', '源代码片段已隐藏')])] : item.text ?
      [diff(item.text.before, '−'), diff(item.text.after, '+')] : [];
    return fold(`${item.path} · ${changes[item.change]}`, el('p', [`${before} · ${meta(item.before)}`]),
      el('p', [`${after} · ${meta(item.after)}`]), ...text);
  });
  const changed = (value) => value === null ? changes.unknown : value ? changes.changed : changes.unchanged;
  const scenarios = data.scenarios.map((row) => fold(`${L('Scenario', '场景')} ${row.index + 1} · ${changed(row.changed)}`,
    el('h4', [before]), row.before ? print(row.before) : el('p', [unavailable()]),
    el('h4', [after]), row.after ? print(row.after) : el('p', [unavailable()])));
  const image = (title, frame, path) => el('figure', [el('figcaption', [`${title} · ${meta(frame)}`]),
    ...(frame && /^\/api\/v1\/admin\/tasks\/[a-f0-9-]+\/comparison\/\d+\/screenshot\/evidence%2F[0-9]-[a-z]+\.png$/i.test(frame.url)
      ? [el('img', [], { src: frame.url, alt: `${title} ${path}`, loading: 'lazy', className: 'evidence' })] : []),
  ]);
  const shots = data.screenshots.map((row) => fold(`${row.path} · ${changed(row.changed)}`,
    image(before, row.before, row.path), image(after, row.after, row.path)));
  const section = (title, children) => el('section', [el('h3', [title]), ...(children.length ? children : [el('p', [unavailable()])])]);
  return [side(before, data.before), side(after, data.after), section(L('Modules', '模块'), modules),
    section(L('Replay scenarios and outcomes', '回放场景及结果'), scenarios), section(L('Screenshots', '截图'), shots)];
}

function mountComparison(box, path, data) {
  const { choices } = data;
  const results = el('div');
  if (choices.length < 2) {
    box.append(el('p', [L('Fewer than two candidate records are available for this task.', '此任务可供比较的候选记录不足两条。')]));
    return;
  }
  const options = () => choices.map((item) => el('option', [
    `${L('Attempt', '尝试')} ${item.attempt}${item.round === null ? '' : ` · ${L('Candidate', '候选')} ${item.round + 1}`} · ${item.status}${item.error ? ` · ${item.error}` : ''}`,
  ], { value: String(item.id) }));
  const before = el('select', options());
  const after = el('select', options());
  const newest = choices.at(-1);
  before.value = String(choices.findLast((item) => item.attempt !== newest.attempt)?.id ?? choices.at(-2).id);
  after.value = String(newest.id);
  const submit = el('button', [L('Compare', '比较')], { type: 'submit' });
  const status = el('p', [], { role: 'status' });
  const form = el('form', [label(L('Before', '之前'), before), label(L('After', '之后'), after), submit], { className: 'filters' });
  form.onsubmit = guarded(box, submit, status, async () => {
    results.replaceChildren();
    const query = new URLSearchParams({ before: before.value, after: after.value });
    const result = await getJSON(`${path}?${query}`);
    results.replaceChildren(...comparisonResults(result));
  });
  const validate = () => after.setCustomValidity(before.value === after.value ? L('Choose two different candidate records.', '请选择两条不同的候选记录。') : '');
  before.onchange = after.onchange = validate;
  box.append(form, status, results);
}

function tokenForm(box, caption, path, fields, payload, reload) {
  const status = el('p', [], { role: 'status' });
  const submit = el('button', [caption], { type: 'submit' });
  const form = el('form', [...fields, submit, status]);
  let last, key;
  form.onsubmit = guarded(box, submit, status, async () => {
    const body = JSON.stringify(payload());
    if (last !== body) { last = body; key = crypto.randomUUID(); }
    await getJSON(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body });
    await reload();
  });
  return fold(caption, form);
}
const tokenInput = (value = '') => el('input', [], { type: 'number', value, required: true, min: 0, max: 1_000_000_000_000, step: 1 });

function mountBudget(box, path, owner) {
  const body = el('div');
  const status = el('p', [], { role: 'status' });
  const filter = el('select', ['', 'unknown', 'reserved', 'settled', 'unused'].map((state) => el('option', [state || L('All calls', '所有调用')], { value: state })));
  const records = el('div');
  const totals = el('div');
  const more = action(L('Load older calls', '加载更早的调用'));
  more.hidden = true;
  let revision = 0, next;
  async function load(older = false) {
    const sequence = ++revision;
    const query = new URLSearchParams();
    if (filter.value) query.set('status', filter.value);
    if (older && next) query.set('before', next);
    const data = await getJSON(`${path}?${query}`);
    if (!box.isConnected || sequence !== revision) return;
    const limit = tokenInput(data.tokenLimit);
    const metrics = [
      [L('Limit', '上限'), data.tokenLimit], [L('Consumed', '已使用'), data.consumed],
      [L('Reserved', '已预留'), data.reserved], [L('Unknown usage holds', '待核对预留'), data.unknown],
      [L('Unknown calls', '待核对调用'), data.unknownCalls], [L('Available', '可用'), data.available],
    ];
    totals.replaceChildren(el('ul', metrics.map(([name, value]) => el('li', [`${name} · ${value.toLocaleString(preferences.language)}`]))),
      el('p', [L(`${data.unledgeredModelEvents} model events have no ledger entry and are excluded from these totals.`, `${data.unledgeredModelEvents} 条模型事件没有账本记录，未计入总计。`)]),
      tokenForm(box, L('Update token limit', '更新令牌上限'), path, [label(L('Account token limit', '账号令牌上限'), limit)],
        () => ({ tokenLimit: limit.valueAsNumber, revision: data.revision }), load),
      el('a', [L('Account audit history', '账号审计记录')], { href: dashboard({ view: 'audit', target: owner }) }));
    const items = data.calls.map((call) => {
      const trace = el('a', [L('Open task trace', '查看任务轨迹')], { href: dashboard({ view: 'trace', kind: 'task', id: call.task_id, event: call.event_id }) });
      const children = [trace, el('p', [L(`Estimate ${call.reserved_tokens} · Actual ${call.actual_tokens ?? 'unknown'}`, `估算 ${call.reserved_tokens} · 实际 ${call.actual_tokens ?? '未知'}`)]),
        fold(L('Ledger history', '账本历史'), print(call.history))];
      if (call.canReconcile) {
        const tokens = tokenInput();
        const confirm = el('input', [], { type: 'checkbox', required: true });
        children.push(tokenForm(box, L('Reconcile usage', '核对用量'), `${path}/${call.event_id}/reconcile`,
          [label(L('Provider-confirmed total (zero only if no charge)', '提供方确认的总用量（仅在无收费时填写零）'), tokens),
            label(L('I verified this call with the provider', '已与提供方核实此调用'), confirm)],
          () => ({ tokens: tokens.valueAsNumber, confirmed: confirm.checked,
            reason: tokens.valueAsNumber === 0 ? 'PROVIDER_NO_CHARGE_CONFIRMED' : 'PROVIDER_USAGE_CONFIRMED' }), load));
      }
      return fold(`#${call.event_id} · ${L('Attempt', '尝试')} ${call.attempt} · ${call.phase} · ${call.status}`, ...children);
    });
    if (older) records.append(...items);
    else records.replaceChildren(...(items.length ? items : [el('p', [L('No matching calls', '没有符合条件的调用')])]));
    next = data.nextBefore;
    more.hidden = !next;
  }
  const refresh = action(L('Refresh ledger', '刷新账本'));
  refresh.onclick = guarded(box, refresh, status, () => load());
  filter.onchange = refresh.onclick;
  more.onclick = guarded(box, more, status, () => load(true));
  body.append(totals, el('div', [label(L('Call status','调用状态'), filter), refresh], { className: 'actions' }), status, records, more);
  box.append(body);
  return load();
}

function mount() {
  region.replaceChildren();
  if (content.childElementCount < 2) return;
  const q = new URLSearchParams(location.search);
  const view = q.get('view') ?? (q.has('kind') ? 'trace' : '');
  const task = view === 'trace' && (q.get('kind') ?? 'task') === 'task' && q.get('id');
  const account = view === 'users' && q.get('user');
  if (!uuid.test(task || account || '')) return;
  const caption = task ? L('Compare QA candidates', '比较 QA 候选') : L('Account token budget', '账号令牌预算');
  const box = fold(caption);
  box.className = 'panel';
  const status = el('p', [], { role: 'status' });
  const reload = action(L('Load records', '加载记录'));
  reload.onclick = guarded(box, reload, status, async () => {
    if (task) {
      const path = `${api}/tasks/${task}/comparison`;
      const data = await getJSON(path);
      if (!box.isConnected) return;
      mountComparison(box, path, data);
    } else {
      const attempt = el('div');
      box.append(attempt);
      try { await mountBudget(attempt, `${api}/users/${account}/token-budget`, account); }
      catch (error) { attempt.remove(); throw error; }
    }
    reload.remove();
  });
  box.append(status, reload);
  box.ontoggle = () => { if (box.open && reload.isConnected) void reload.onclick(); };
  region.append(box);
}
new MutationObserver(mount).observe(content, { childList: true });
mount();
