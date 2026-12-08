import { getJSON } from './preview-client.js';
import { preferences } from './ui.js';

const panel = document.querySelector('#observability');
const form = panel.querySelector('form');
const output = panel.querySelector('[role=status]');
const results = panel.querySelector('#observation-results');
const L = (en, zh) => preferences.language === 'zh-CN' ? zh : en;
const sample = (n) => `n=${n}`;
const ratio = (value, total) => total ? `${(100 * value / total).toFixed(1)}% (${value}/${total})` : L('Unknown (n=0)', '未知（n=0）');
const timed = (mean, n) => `${mean == null ? L('Unknown','未知') : `${mean} ms`} (${sample(n)})`;
let request = 0, data;
function render() {
  panel.querySelector('summary').textContent = L('Play and generation metrics','游玩及生成指标');
  for (const [key, en, zh] of [['from','From (UTC)','开始日期（UTC）'], ['to','Before (UTC)','截止日期（不含，UTC）'],
    ['game','Game ID','游戏 ID'], ['version','Version ID','版本 ID']]) form.querySelector(`[data-label=${key}]`).textContent = L(en,zh);
  form.querySelector('button').textContent = L('Refresh metrics','刷新指标');
  if (!data) return;
  const nodes = [];
  const add = (tag, text, parent) => {
    const node = document.createElement(tag);
    node.textContent = text;
    if (parent) parent.append(node);
    else nodes.push(node);
    return node;
  };
  const counts = Object.fromEntries(data.play.map(({ phase, samples }) => [phase, samples]));
  const phase = (key) => counts[key] ?? 0;
  add('p', `${data.from} → ${data.to}`);
  add('h3', L('Public Play events','公开游玩事件'));
  let list = add('ul', '');
  for (const [key,en,zh] of [['page_view','Pages','页面'],['load_start','Load attempts','加载尝试'],['load_success','Ready','就绪'],
    ['load_failed','Load failures','加载失败'],['game_start','Player starts','玩家开局'],['game_end','Ended','结束'],
    ['game_exit','Exits','退出'],['runtime_failed','Runtime failures after readiness','就绪后运行失败']]) add('li', `${L(en,zh)} · ${phase(key)}`, list);
  add('li', `${L('Load failure share of reported outcomes','已报告加载结果中的失败占比')} · ${ratio(phase('load_failed'), phase('load_success') + phase('load_failed'))}`, list);
  add('h3', L('Mean client time','平均客户端耗时'));
  list = add('ul','');
  for (const [key,en,zh] of [['load_success','Load to ready','加载至就绪'],['load_failed','Load to error','加载至失败'],
    ['game_start','Ready to player start','就绪至开局'],['game_end','Start to end','开局至结束']]) {
    const measure = data.timings.find((row) => row.phase === key);
    add('li', `${L(en,zh)} · ${timed(measure?.meanMs, measure?.samples ?? 0)}`, list);
  }
  add('h3', L('Bundle responses and mean backend time','游戏包响应及平均后端耗时'));
  const buckets = { full:L('Full response (200)','完整响应（200）'), revalidated:L('Cache revalidation (304)','缓存重新验证（304）'),
    bypass:L('Private preview (no-store)','私有预览（不缓存）'), unknown:L('Unknown cache outcome','未知缓存结果') };
  list = add('ul','');
  for (const row of data.bundle) {
    const visibility = row.visibility === 'public' ? L('Public','公开') : row.visibility === 'preview' ? L('Preview','预览') : L('Unknown','未知');
    add('li', `${visibility} · ${buckets[row.cache] ?? buckets.unknown} · ${sample(row.samples)} · ${timed(row.meanMs,row.timingSamples)}`, list);
  }
  if (!data.bundle.length) add('li', L('No bundle response samples','暂无游戏包响应样本'), list);
  const byCache = (state) => data.bundle.find((row) => row.visibility === 'public' && row.cache === state)?.samples ?? 0;
  add('li', `${L('Public revalidation share of successful responses','公开成功响应中的缓存重新验证占比')} · ${ratio(byCache('revalidated'), byCache('full') + byCache('revalidated'))}`, list);
  if (data.failures.length) {
    add('h3', L('Most frequent load and runtime diagnostics','最常见的加载与运行诊断'));
    list = add('ul','');
    for (const row of data.failures) add('li', `${row.phase} · ${row.code ?? L('Unknown','未知')} · ${sample(row.samples)}`, list);
  }
  const g = data.generation;
  add('h3', L('Generation and model cost','生成与模型费用'));
  list = add('ul','');
  add('li', `${L('Generation success among terminal tasks','已结束任务的生成成功率')} · ${ratio(g.tasks.succeeded,g.tasks.samples)}`, list);
  add('li', `${L('Repair roles / recorded model roles','修复角色记录 / 模型角色记录')} · ${g.repairs}/${g.roleSamples}`, list);
  add('li', `${L('Known requests','已知请求')} · ${g.requestSamples ? g.requests : L('Unknown','未知')} (${g.requestSamples}/${g.roleSamples})`, list);
  add('li', `${L('Known total tokens','已知令牌总数')} · ${g.tokenSamples ? g.tokens : L('Unknown','未知')} (${g.tokenSamples}/${g.roleSamples})`, list);
  add('li', `${L('Mean model role time','平均模型角色耗时')} · ${timed(g.meanMs,g.timedRoles)}`, list);
  for (const {currency, amount, samples} of g.estimates) add('li', `${L('Known estimated subtotal','已知费用小计')} · ${currency} ${amount.toFixed(6)} (${samples}/${g.roleSamples})`, list);
  add('li', `${L('Unknown price or billable usage','价格或计费用量未知')} · ${g.unpricedRoles}/${g.roleSamples}`, list);
  add('p', L('Estimate source: ADMIN_MODEL_RATES per million tokens. Failed and interrupted calls may have incomplete usage.',
    '估算来源：ADMIN_MODEL_RATES，每百万令牌费率。失败和中断调用的用量可能不完整。'));
  results.replaceChildren(...nodes);
}
async function refresh() {
  const token = ++request;
  output.textContent = L('Loading…','正在加载…');
  const query = new URLSearchParams([...new FormData(form)].filter(([,value]) => value));
  try {
    const response = await getJSON(`/api/v1/admin/observability?${query}`);
    if (token === request) { data = response; output.textContent = ''; render(); }
  } catch { if (token === request) output.textContent = L('Metrics could not be loaded.','无法加载指标。'); }
}
form.onsubmit = (event) => { event.preventDefault(); void refresh(); };
panel.ontoggle = () => { if (panel.open) void refresh(); };
preferences.subscribe(({ languageChanged }) => { if (languageChanged) render(); });
render();
if (panel.open) void refresh();
