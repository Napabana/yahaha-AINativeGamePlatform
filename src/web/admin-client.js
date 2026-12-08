import { getJSON, openRuntime } from './preview-client.js';
import { errorCopy, preferences } from './ui.js';

const api = '/api/v1/admin';
const $ = (id) => document.getElementById(id);
const L = (en, zh) => preferences.language === 'zh-CN' ? zh : en;
const pages = { overview:['Operations overview','运营概览'], users:['User management','用户管理'], games:['Game management','游戏管理'], runtime:['Game activity','游戏运行情况'], tasks:['Task records','任务记录'], trace:['Trace search','轨迹查询'], moderation:['Moderation','审核队列'], audit:['Audit history','审计记录'] };
const states = { published:['Published','已发布'], draft:['Draft','草稿'], taken_down:['Taken down','已下架'], quarantined:['Quarantined','已隔离'], archived:['Archived','已归档'], pending:['Pending','待处理'], running:['Running','运行中'], succeeded:['Succeeded','成功'], failed:['Failed','失败'], creator:['Creator','创作者'], admin:['Admin','管理员'], approved:['Approved','已通过'], rejected:['Rejected','已驳回'], all:['All','全部'], input:['Input','生成前'], output:['Output','生成后'], integrity:['Integrity','完整性'] };
const scopes = { task:['Task','任务'], game:['Game','游戏'], version:['Version','版本'], session:['Play session','游玩会话'], request:['Request','请求'], operator:['Operator','操作人'] };
let generation = 0, stream, stopPreview;
const missing = () => L('No data','暂无数据');
const name = (key) => Object.hasOwn(states,key) ? L(...states[key]) : key ?? missing();
const date = (value) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString(preferences.language,{ timeZone:'UTC' }) : missing();
function el(tag, children = [], props = {}) {
  const element = Object.assign(document.createElement(tag),props);
  element.append(...children.map((child) => child instanceof Node ? child : String(child ?? missing())));
  return element;
}
const url = (page, values = {}) => `/admin?${new URLSearchParams({ view:page,...values })}`;
const link = (text, href) => el('a',[text],{ href });
const traceLink = (kind,id,label = id,event) => link(label,url('trace',{ kind,id,...(event ? {event} : {}) }));
const button = (label,click) => el('button',[label],{ type:'button',onclick:click });
const field = (label,control) => el('label',[el('span',[label]),control],{ className:'field' });
const input = (name,value = '',props = {}) => el('input',[],{ name,value,...props });
const select = (name,value,choices) => {
  const control = el('select',choices.map(([key,label]) => el('option',[label],{ value:key })),{ name });
  control.value = value;
  return control;
};
const group = (...children) => el('div',children,{ className:'actions' });
const json = (value) => el('pre',[JSON.stringify(value,null,2)]);
const details = (title,...children) => el('details',[el('summary',[title]),...children]);
const section = (title,...children) => el('section',[el('h2',[title]),...children]);
const badge = (value) => el('span',[name(value)],{ className:'badge' });
const panel = (...children) => el('div',children,{ className:'panel' });
const get = (path,params) => getJSON(`${api}${path}${params?.size ? `?${params}` : ''}`);
const queryFor = (q,keys) => new URLSearchParams([...q].filter(([key]) => keys.includes(key)));
const listQuery = (q,keys = []) => queryFor(q,[...keys,'sort','direction','page']);
function notify(message = '',error = false) {
  $('status').textContent = message;
  $('status').toggleAttribute('data-error',error);
}
function navigate(page,q,changes) {
  const next = Object.fromEntries(q);
  for (const [key,value] of Object.entries(changes)) {
    if (value == null || value === '') delete next[key];
    else next[key] = value;
  }
  history.pushState(null,'',url(page,next));
  void render(true);
}
const search = (q,key,label,props) => field(label,input(key,q.get(key) ?? '',props));
const choice = (q,key,label,values,fallback = '') => field(label,select(key,q.get(key) ?? fallback,[['',name('all')],...values.map((value) => [value,name(value)])]));
const dates = (q) => [search(q,'from',L('From (UTC)','开始日期（UTC）'),{type:'date'}), search(q,'to',L('Before (UTC)','截止日期（不含，UTC）'),{type:'date'})];
function filters(page,q,...fields) {
  const form = el('form',[...fields,el('button',[L('Apply filters','应用筛选')],{type:'submit'})],{className:'filters'});
  form.onsubmit = (event) => {
    event.preventDefault();
    const changes = Object.fromEntries([...new FormData(form)].map(([key,value]) => [key,value.trim()]));
    navigate(page,q,{ ...changes,page:null });
  };
  return form;
}
function table(columns,rows,{page,q,sort} = {}) {
  const headings = columns.map(([label,key]) => {
    const th = el('th',[],{scope:'col'});
    if (!key) { th.textContent = label; return th; }
    const direction = q.get('direction') ?? 'desc';
    const active = (q.get('sort') ?? sort) === key;
    if (active) th.setAttribute('aria-sort',direction === 'desc' ? 'descending' : 'ascending');
    th.append(button(`${label}${active ? direction === 'desc' ? ' ↓' : ' ↑' : ''}`,() => navigate(page,q,{sort:key,direction:active && direction === 'desc' ? 'asc' : 'desc',page:null})));
    return th;
  });
  const body = rows.length ? rows.map((row) => el('tr',row.map((cell) => el('td',[cell])))) : [el('tr',[el('td',[L('No matching records','没有符合条件的记录')],{colSpan:columns.length,className:'empty'})])];
  return el('div',[el('table',[el('thead',[el('tr',headings)]),el('tbody',body)])],{className:'sheet',tabIndex:0});
}
function list(page,q,data,columns,rows,sort) {
  const prev = button(L('Previous','上一页'),() => navigate(page,q,{page:data.page-1}));
  const next = button(L('Next','下一页'),() => navigate(page,q,{page:data.page+1}));
  prev.disabled = data.page <= 1;
  next.disabled = data.page * data.pageSize >= data.total;
  return [table(columns,rows,{page,q,sort}),el('div',[prev,L(`Page ${data.page} · ${data.total} records`,`第 ${data.page} 页 · ${data.total} 条记录`),next],{className:'pager'})];
}
function command(label,path,controls = [],payload = () => ({})) {
  const submit = el('button',[label],{type:'submit'});
  const form = el('form',[...controls,field(L('Reason','操作原因'),input('reason','',{required:true,minLength:3,maxLength:240})),submit]);
  let last, key;
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const data = new FormData(form);
    const body = JSON.stringify({ ...payload(data),reason:data.get('reason') });
    if (last !== body) { last = body; key = crypto.randomUUID(); }
    submit.disabled = true;
    try {
      const result = await getJSON(`${api}${path}`,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},body,signal:AbortSignal.timeout(22000)});
      if (!form.isConnected) return;
      const token = generation + 1;
      await render();
      if (token === generation) notify(result.verified === false ? L(`Verification failed (${result.code}). Version quarantined.`,`验证失败（${result.code}），版本已隔离。`) : L('Action recorded','操作已记录'),result.verified === false);
    } catch (error) { if (form.isConnected) notify(errorCopy(error),true); }
    finally { submit.disabled = false; }
  };
  return details(label,form);
}
const col = (en,zh,key) => [L(en,zh),key];

async function overview(q) {
  const data = await get('/overview',queryFor(q,['from','to']));
  const window = Object.fromEntries(queryFor(q,['from','to']));
  const metrics = [[L('Registered users','注册用户'),data.users,'users',{}],[L('Published games','已发布游戏'),data.published,'games',{status:'published'}],[L('Play starts','游玩次数'),data.plays,'runtime',window],[L('Failed tasks','失败任务'),data.failed,'tasks',{...window,from:data.from.slice(0,10),status:'failed'}]];
  return [filters('overview',q,...dates(q)),el('div',metrics.map(([label,count,page,params]) => el('a',[el('strong',[count]),el('span',[label])],{href:url(page,params),className:'metric'})),{className:'metrics'}),el('p',[L('Play starts count one event per session. Failed tasks count tasks currently marked failed. UTC range','每个会话最多记录一次开局。失败任务按当前状态统计。UTC 时间范围'),` ${date(data.from)} – ${date(data.to)}`])];
}
async function users(q) {
  const id = q.get('user');
  if (id) {
    const row = await get(`/users/${id}`);
    const policy = row.policy;
    const number = (key,value,max) => input(key,value,{type:'number',required:true,min:0,max});
    return [el('h2',[row.display_name]),el('p',[row.email,` · ${date(row.created_at)}`]),group(link(L('View works','查看作品'),url('games',{owner:id})),link(L('Generation tasks','生成任务'),url('tasks',{owner:id})),link(L('Failures','失败记录'),url('tasks',{owner:id,status:'failed'}))),panel(command(L('Edit account policy','编辑账号策略'),`/users/${id}/policy`,[
      field(L('Maximum bytes per upload','单次上传字节上限'),number('upload',policy?.upload_bytes ?? 104857600,104857600)),
      field(L('Daily tasks and manual retries','每日任务及人工重试次数'),number('tasks',policy?.daily_tasks ?? 100,100)),
      field(L('Require input and output review','要求生成前后审核'),input('review','yes',{type:'checkbox',checked:Boolean(policy?.review_required)})),
    ],(data) => ({ uploadBytes:Number(data.get('upload')),dailyTasks:Number(data.get('tasks')),reviewRequired:data.has('review') })))];
  }
  const data = await get('/users',listQuery(q,['q','role']));
  const columns = [col('Name','昵称','name'),col('Email','邮箱','email'),col('Role','角色','role'),col('Registered','注册时间','created'),col('Works','作品数','works')];
  const rows = data.items.map((r) => [link(r.display_name,url('users',{user:r.id})),r.email,badge(r.role),date(r.created_at),link(r.works,url('games',{owner:r.id}))]);
  return [filters('users',q,search(q,'q',L('Name or email','昵称或邮箱')),choice(q,'role',L('Role','角色'),['creator','admin'])),...list('users',q,data,columns,rows,'created')];
}
function metadata(path,row) {
  return command(L('Edit metadata','编辑元信息'),`${path}/metadata`,[
    field(L('Title','标题'),input('title',row.title,{ required:true,maxLength:64 })),
    field(L('Description','简介'),el('textarea',[],{ name:'description',value:row.description,required:true,maxLength:240 })),
    field(L('Tags, separated by commas','标签，以逗号分隔'),input('tags',JSON.parse(row.tags_json).join(', '))),
  ],(d) => ({title:d.get('title').trim(),description:d.get('description').trim(),tags:d.get('tags').split(/[,，]/).map((s) => s.trim()).filter(Boolean)}));
}
async function games(q) {
  const id = q.get('game'), version = q.get('version');
  const base = `/games/${id}`;
  if (id && version) {
    const path = `${base}/versions/${version}`;
    const data = await get(`${path}/objects`);
    const row = data.version;
    const frame = el('div',[],{className:'preview'});
    const preview = button(L('Start preview','启动预览'),async () => {
      const token = generation;
      try {
        const [descriptor,{runtimeOrigin}] = await Promise.all([get(`${path}/preview`),getJSON('/runtime-config.json')]);
        if (token !== generation) return;
        stopPreview?.();
        stopPreview = openRuntime({descriptor,runtimeOrigin,container:frame,onState(state,error) {
          if (state === 'error') notify(errorCopy(error),true);
          if (state === 'closed') stopPreview?.();
        }});
      } catch (error) { if (token === generation) notify(errorCopy(error),true); }
    });
    const objects = data.items.map((item) => [el('code',[item.path]),item.size,item.mime_type,el('code',[item.sha256]),item.private ? L('Private evidence','私有证据') : L('Bundle file','包文件')]);
    return [el('h2',[`${row.title} / v${row.version_no}`]),group(link(L('Game details','游戏详情'),url('games',{game:id})),link(L('Runtime','运行情况'),url('runtime',{game:id,version})),traceLink('version',version,L('Version trace','版本轨迹')),
      ...(row.source_task_id ? [traceLink('task',row.source_task_id,L('Generation and checkpoints','生成轨迹及检查点'))] : [])),
      panel(metadata(path,row),command(L('Verify size, hash and signature','复验大小、摘要与签名'),`${path}/verify`),data.quarantined ? command(L('Release quarantine','解除隔离'),`${path}/release`) : command(L('Quarantine version','隔离版本'),`${path}/quarantine`)),
      preview,frame,section(L('Version object inventory','版本对象清单'),table([col('Path','逻辑路径'),col('Bytes','字节'),col('MIME','媒体类型'),['SHA-256'],col('Access','访问范围')],objects))];
  }
  if (id) {
    const row = await get(base,listQuery(q));
    const versions = row.versions.items.map((v) => [link(`v${v.version_no}`,url('games',{game:id,version:v.version_id})),v.title,badge(v.restricted ? 'quarantined' : v.status),date(v.created_at)]);
    return [el('h2',[row.title]),el('p',[row.description]),group(badge(row.status),link(row.author,url('users',{user:row.owner_id})),link(L('Game activity','游戏运行情况'),url('runtime',{game:id})),link(L('Related tasks','相关任务'),url('tasks',{game:id})),traceLink('game',id,L('Game trace','游戏轨迹')),
      ...(row.live ? [link(L('Play public version','游玩公开版本'),row.play),link(L('Public descriptor','公开描述符'),row.descriptor)] : [])),
      panel(metadata(base,row),...(row.status === 'taken_down' ? [command(L('Restore public access','恢复公开访问'),`${base}/restore`)] : row.underlying_status === 'published' ? [command(L('Take down game','下架游戏'),`${base}/takedown`)] : [])),
      section(L('Versions','版本'),...list('games',q,row.versions,[col('Version','版本','version'),col('Title','标题'),col('Status','状态'),col('Created','创建时间')],versions,'version'))];
  }
  const data = await get('/games',listQuery(q,['q','author','owner','status']));
  const columns = [col('Cover','封面'),col('Title','标题','title'),col('Author','作者','author'),col('Status','发布状态','status'),col('Public version','公开版本'),col('Updated','更新时间','updated')];
  const rows = data.items.map((r) => [r.cover ? el('img',[],{src:r.cover,alt:'',loading:'lazy',className:'cover'}) : null,link(r.title,url('games',{game:r.id})),link(r.author,url('users',{user:r.owner_id})),badge(r.status),r.status === 'published' && r.current_version_id ? link(r.current_version_id,url('games',{game:r.id,version:r.current_version_id})) : null,date(r.updated_at)]);
  return [filters('games',q,search(q,'q',L('Title','标题')),search(q,'author',L('Author','作者')),choice(q,'status',L('Status','发布状态'),['published','draft','taken_down','quarantined','archived'])),...list('games',q,data,columns,rows,'updated')];
}
async function runtime(q) {
  const data = await get('/runtime',listQuery(q,['game','version','from','to','failures']));
  const failures = q.get('failures') === '1';
  const window = Object.fromEntries(queryFor(q,['from','to']));
  const columns = failures ? [col('Game','游戏','game'),col('Time','时间','recent'),col('Error','错误'),col('Session','会话')] : [col('Game','游戏','game'),col('Version','版本'),col('Plays','游玩次数','plays'),col('Loaded','加载成功'),col('Failures','加载失败','failed'),col('Last failure','最近异常','recent'),col('Generation','生成记录')];
  const rows = data.items.map((r) => failures ? [link(r.title,url('games',{game:r.game_id,version:r.version_id})),date(r.started_at),r.code,traceLink('session',r.session_id,r.session_id,r.id)] :
    [link(r.title,url('games',{game:r.game_id})),link(`v${r.version_no}`,url('games',{game:r.game_id,version:r.version_id})),r.plays,r.loaded,r.failed ? link(r.failed,url('runtime',{...window,game:r.game_id,version:r.version_id,failures:1})) : r.failed,date(r.last_error),r.source_task_id ? traceLink('task',r.source_task_id,L('Timeline and checkpoints','时间线及检查点')) : null]);
  return [filters('runtime',q,search(q,'game',L('Game ID','游戏 ID')),search(q,'version',L('Version ID','版本 ID')),...dates(q)),el('p',[L('Counts use recorded game_start, load_success and load_failed events. Each phase counts once per play session.','按已记录的 game_start、load_success 和 load_failed 统计。每个游玩会话的同类事件计一次。')]),...list('runtime',q,data,columns,rows,'recent')];
}
async function tasks(q) {
  const data = await get('/tasks',listQuery(q,['owner','game','status','code','from','to']));
  const columns = [col('Task','任务'),col('Author','作者'),col('Status','状态','status'),col('Attempt','尝试','attempt'),col('Error','错误'),col('Created','创建时间','created')];
  const rows = data.items.map((r) => [traceLink('task',r.id),r.author,badge(r.review_state === 'pending' ? 'pending' : r.status),r.error_code ? r.attempt : r.attempt,r.error_code,date(r.created_at)]);
  return [filters('tasks',q,choice(q,'status',L('Status','状态'),['pending','running','succeeded','failed']),search(q,'code',L('Error code','错误代码')),...dates(q)),...list('tasks',q,data,columns,rows,'created')];
}
async function moderation(q) {
  const id = q.get('case');
  if (id) {
    const row = await get(`/moderation/${id}`);
    const choices = [['approved',name('approved')],...(row.state === 'pending' ? [['rejected',name('rejected')]] : [])];
    return [el('h2',[`${name(row.kind)} #${row.id}`]),group(badge(row.state),row.code,
      ...(row.task_id ? [traceLink('task',row.task_id,L('Task and replay evidence','任务与回放证据'))] : []),...(row.version_id ? [traceLink('version',row.version_id,L('Version trace','版本轨迹'))] : [])),
      ...(row.input ? [details(L('Private input and attachments','私有输入及素材'),json({ ...row.input,assets:row.assets,references:row.references }))] : []),
      ...(row.state !== 'approved' ? [panel(command(L('Resolve case','裁决案件'),`/moderation/${id}/resolve`,[field(L('Decision','裁决'),select('decision','approved',choices))],(d) => ({decision:d.get('decision')})))] : [])];
  }
  const data = await get('/moderation',listQuery(q,['state']));
  const rows = data.items.map((r) => [link(`#${r.id}`,url('moderation',{case:r.id})),name(r.kind),badge(r.state),r.code,date(r.created_at)]);
  const picker = field(L('State','状态'),select('state',q.get('state') ?? 'pending',['pending','approved','rejected','all'].map((key) => [key,name(key)])));
  return [filters('moderation',q,picker),...list('moderation',q,data,[col('Case','案件'),col('Type','类型'),col('State','状态','state'),col('Code','代码'),col('Created','创建时间','created')],rows,'created')];
}
async function audit(q) {
  const data = await get('/audit',listQuery(q,['target']));
  const rows = data.items.map((r) => [date(r.created_at),r.actor ?? L('System or local CLI','系统或本地命令行'),r.action,r.target_id,r.reason,details(L('Before and after','变更前后'),json({before:JSON.parse(r.before_json),after:JSON.parse(r.after_json)}))]);
  return [filters('audit',q,search(q,'target',L('Target ID','目标 ID'))),...list('audit',q,data,[col('Time','时间','recent'),col('Operator','操作人'),col('Action','操作','action'),col('Target','目标'),col('Reason','原因'),col('Change','变更')],rows,'recent')];
}

function lazy(label,load) {
  const box = details(label);
  box.ontoggle = async () => {
    if (!box.open || box.dataset.loaded) return;
    box.dataset.loaded = 'true';
    try { box.append(...await load()); }
    catch (error) { delete box.dataset.loaded; notify(errorCopy(error),true); }
  };
  return box;
}
function eventLine(event,scope) {
  const refs = Object.keys(scopes).map((kind) => [kind,event[kind === 'operator' ? 'actor_id' : `${kind}_id`]]);
  const item = el('li',[el('strong',[`${event.phase} · ${name(event.status)}`]),el('div',[`#${event.id} · ${event.role} · ${date(event.started_at)}${event.code ? ` · ${event.code}` : ''}`]),group(...refs.filter(([,id]) => id).map(([kind,id]) => traceLink(kind,id,L(...scopes[kind]))),...(event.parent_id ? [link(`#${event.parent_id}`,`#event-${event.parent_id}`)] : [])),lazy(L('Event fields','事件字段'),async () => [json(await get(`/events/${event.id}`,scope))])],{id:`event-${event.id}`});
  item.toggleAttribute('data-alert',event.status === 'failed' || event.status === 'uncertain');
  return item;
}
function checkpoints(task,rows) {
  const items = rows.map((row) => {
    const content = [el('p',[`${row.stage} · #${row.event_id} · ${date(row.completed_at)}`]),details(L('Fingerprints','指纹'),json(row))];
    if (/^(code|qa)_[0-2]$/.test(row.stage)) content.push(lazy(L('Candidate and replay evidence','候选与回放证据'),async () => {
      const evidence = await get(`/tasks/${task.id}/candidates/${row.stage}`);
      const frames = (evidence.frames ?? []).filter((item) => Array.isArray(item) && /^[a-zA-Z0-9+/=]+$/.test(item[1]));
      return [...(evidence.issue ? [el('p',[evidence.issue])] : []),...(evidence.report ? [json(evidence.report)] : []),
        ...(evidence.modules ?? []).map((mod) => details(mod.path,el('pre',[mod.code]))),
        ...frames.map(([path,b64]) => el('img',[],{src:`data:image/png;base64,${b64}`,alt:path,loading:'lazy',className:'evidence'}))];
    }));
    return el('li',content);
  });
  return section(L('Checkpoints','检查点'),items.length ? el('ul',items) : el('p',[missing()]));
}
function billing(usage) {
  const unknown = L('Unknown','未知');
  const money = (amount,currency) => amount == null ? unknown : `${currency} ${amount.toFixed(6)}`;
  const columns = [col('Stage','阶段'),col('Model','模型'),col('Requests','请求数'),col('Input / output','输入 / 输出'),col('Cache read / write','缓存读 / 写'),col('Latency (ms)','耗时（毫秒）'),col('Estimate','估算')];
  const attempts = usage.attempts.map((a) => {
    const rows = a.calls.map((c) => [link(`${c.phase} #${c.eventId}`,`#event-${c.eventId}`),c.model,c.requests,`${c.tokens.input ?? '?'} / ${c.tokens.output ?? '?'}`,`${c.tokens.cacheRead ?? '?'} / ${c.tokens.cacheWrite ?? '?'}`,c.elapsedMs,money(c.estimate,c.rate?.currency)]);
    return details(`${L('Attempt','尝试')} ${a.attempt} · ${L('Tokens','令牌')} ${a.totalTokens ?? unknown} · ${L('Repairs','修复')} ${a.repairs} · ${money(a.estimate,a.currency)}`,table(columns,rows));
  });
  return section(L('Usage and estimated billing','用量与费用估算'),el('p',[L('Estimates use ADMIN_MODEL_RATES. Missing rates or usage appear as unknown.','费用按 ADMIN_MODEL_RATES 估算。缺少费率或用量时显示未知。')]),...attempts);
}
function retry(task,token) {
  const uncertain = ['MODEL_UNCERTAIN','MODEL_FAILED'].includes(task.error?.code);
  const submit = el('button',[L('Retry failed attempt','重试失败的尝试')],{type:'submit'});
  const confirmation = uncertain ? L('Confirm a model request may be billed again','确认模型调用可能再次计费') : L('Resume from verified checkpoints','确认从已验证的检查点继续');
  const form = el('form',[field(confirmation,input('confirm','on',{type:'checkbox',required:true})),submit],{className:'actions'});
  form.onsubmit = async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      await getJSON(`${api}/tasks/${task.id}/retry`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({attempt:task.attempt,reason:uncertain ? 'RETRY_UNCERTAIN' : 'SERVICE_RESTORED'})});
      if (token === generation) await render();
    } catch (error) { if (token === generation) notify(errorCopy(error),true); }
    finally { submit.disabled = false; }
  };
  return form;
}
const optional = async (path,params) => {
  try { return await get(path,params); }
  catch (error) { if (error.status !== 404) throw error; return null; }
};
async function trace(q,token) {
  const id = q.get('id');
  const kind = Object.hasOwn(scopes,q.get('kind')) ? q.get('kind') : 'task';
  const scope = queryFor(q,['id','code','attempt']);
  scope.set('kind',kind);
  const form = filters('trace',q,field(L('Scope','查询范围'),select('kind',kind,Object.entries(scopes).map(([key,label]) => [key,L(...label)]))),
    search(q,'id',L('Identifier','标识符'),{required:true,maxLength:36}),search(q,'code',L('Error code','错误代码')),search(q,'attempt',L('Attempt','尝试'),{type:'number',min:0,max:9999}));
  if (!id) return [form];
  const [page,context,usage] = await Promise.all([get('/events',scope),['task','game','version'].includes(kind) ? optional('/trace',new URLSearchParams({kind,id})) : null,kind === 'task' ? optional(`/tasks/${id}/usage`) : null]);
  const timeline = el('ol',page.events.map((event) => eventLine(event,scope)),{className:'timeline'});
  const seen = new Set(page.events.map((event) => event.id));
  let before = page.nextBefore;
  const older = button(L('Load older events','加载更早的事件'),async () => {
    older.disabled = true;
    try {
      const params = new URLSearchParams(scope);
      params.set('before',before);
      const data = await get('/events',params);
      const events = data.events.filter((event) => !seen.has(event.id));
      events.forEach((event) => seen.add(event.id));
      timeline.prepend(...events.map((event) => eventLine(event,scope)));
      before = data.nextBefore;
      older.hidden = !before;
    } catch (error) { if (token === generation) notify(errorCopy(error),true); }
    finally { older.disabled = false; }
  });
  older.hidden = !before;
  setTimeout(async () => {
    if (token !== generation) return;
    const params = new URLSearchParams(scope);
    params.set('after',page.events.at(-1)?.id ?? 0);
    stream = new EventSource(`${api}/events/stream?${params}`);
    stream.addEventListener('trace',({data}) => {
      const event = JSON.parse(data);
      if (token !== generation || seen.has(event.id)) return;
      seen.add(event.id);
      timeline.append(eventLine(event,scope));
    });
    const desired = q.get('event');
    if (!desired) return;
    if (!$(`event-${desired}`)) {
      try {
        const event = await get(`/events/${desired}`,scope);
        if (token === generation && !seen.has(event.id)) { seen.add(event.id); timeline.prepend(eventLine(event,scope)); }
      } catch (error) { if (token === generation) notify(errorCopy(error),true); }
    }
    if (token === generation) $(`event-${desired}`)?.scrollIntoView({block:'center'});
  },0);
  const items = [form];
  const task = context?.task, target = context?.target;
  if (task) items.push(group(badge(task.status),`${L('Attempt','尝试')} ${task.attempt}`,task.error ? `${task.error.code} · ${task.error.message}` : '',...(kind === 'task' ? [] : [traceLink('task',task.id,L('Task usage and retry','任务用量及重试'))])));
  if (target && target.status !== 'staging') items.push(link(L('Game and version','游戏及版本'),url('games',{game:target.gameId,version:target.versionId})));
  if (task && kind === 'task' && context.canRetry) items.push(retry(task,token));
  items.push(section(L('Timeline','时间线'),older,timeline));
  if (!page.events.length) timeline.append(el('li',[missing()]));
  if (task) items.push(checkpoints(task,context.checkpoints));
  if (usage) items.push(billing(usage));
  return items;
}

const loaders = { overview,users,games,runtime,tasks,trace,moderation,audit };
async function render(focus = false) {
  const token = ++generation;
  stream?.close();
  stopPreview?.();
  stream = stopPreview = null;
  const q = new URLSearchParams(location.search);
  const requested = q.get('view');
  const page = Object.hasOwn(loaders,requested) ? requested : q.has('kind') && q.has('id') ? 'trace' : 'overview';
  q.delete('view');
  $('workspace-label').textContent = L('Operations','运营工作台');
  $('page-title').textContent = L(...pages[page]);
  document.title = `${L(...pages[page])} | Yahaha`;
  $('admin-nav').replaceChildren(...Object.entries(pages).map(([key,label]) => {
    const item = link(L(...label),url(key));
    if (key === page) item.setAttribute('aria-current','page');
    return item;
  }));
  const content = $('content');
  content.replaceChildren();
  notify(L('Loading…','正在加载…'));
  if (focus) $('admin-main').focus();
  try {
    const nodes = await loaders[page](q,token);
    if (token === generation) { content.replaceChildren(...nodes); notify(); }
  } catch (error) {
    if (token === generation) { notify(errorCopy(error),true); content.append(button(L('Reload','重新加载'),() => render())); }
  }
}
document.addEventListener('click',(event) => {
  const a = event.target.closest('a');
  if (!a?.getAttribute('href')?.startsWith('/admin?') || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  history.pushState(null,'',a.href);
  void render(true);
});
window.addEventListener('popstate',() => render());
window.addEventListener('pagehide',() => { stream?.close(); stopPreview?.(); });
window.addEventListener('pageshow',(event) => { if (event.persisted) void render(); });
preferences.subscribe(({languageChanged}) => { if (languageChanged) void render(); });
void render();
