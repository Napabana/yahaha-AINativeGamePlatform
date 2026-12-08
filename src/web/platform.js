import { preferences, text, bind } from './ui.js';
import { uuid } from './scene-contract.js';

const copy = (en, zh) => () => preferences.language === 'zh-CN' ? zh : en;
const paths = {
  home: 'M3 10 12 3l9 7v10H15v-7H9v7H3z',
  search: 'M20 20l-5-5 M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0',
  create: 'M12 5v14 M5 12h14',
  works: 'M3 7V5h7l3 3h8v12H3z',
  history: 'M3 11a9 9 0 1 1 2 7 M3 4v7h7 M12 7v5l3 2',
  heart: 'M12 20 4 12C-2 4 8 0 12 7c4-7 14-3 8 5z',
  account: 'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M4 21a8 8 0 0 1 16 0',
  tasks: 'M5 5h14v15H5z M8 9h8 M8 13h8',
};
function link(parent, href, name, labels) {
  const a = document.createElement('a');
  a.href = href;
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('aria-hidden','true');
  const path = document.createElementNS(svg.namespaceURI,'path');
  path.setAttribute('d',paths[name]);
  svg.append(path);
  const label = document.createElement('span');
  text(label, copy(...labels));
  bind(a, 'aria-label', copy(...labels));
  a.append(svg,label);
  if (href === location.pathname) a.setAttribute('aria-current','page');
  parent.append(a);
  return a;
}

const rail = document.createElement('nav');
rail.className = 'platform-rail';
bind(rail,'aria-label',copy('Platform','平台导航'));
const brand = document.createElement('a');
brand.href = '/';
brand.className = 'rail-brand';
brand.innerHTML = '<b class="brand-sigil" aria-hidden="true">Y</b><strong>Yahaha</strong>';
brand.setAttribute('aria-label','Yahaha');
rail.append(brand);
link(rail,'/','home',['Explore','游戏大厅']);
const search = link(rail,'/#filters','search',['Search','搜索']);
search.addEventListener('click', e => {
  const input = document.querySelector('#filters [name=q]');
  if (input && location.pathname === '/') { e.preventDefault(); input.focus(); }
});
link(rail,'/create','create',['Create','创作']);
link(rail,'/works','works',['My games','我的作品']);
link(rail,'/favorites','heart',['Favorites','我的收藏']);
const recent = link(rail,'#played','history',['Play history','游玩历史']);
const account = link(rail,'/auth','account',['Sign in','登录']);
account.className = 'rail-account';
document.body.prepend(rail);
document.body.classList.add('platform');
const top = document.querySelector('header.top');
const context = document.createElement('strong');
context.className = 'top-context';
const studio = location.pathname.startsWith('/create');
text(context, studio ? copy('Creator Studio','创作工作室') : location.pathname.startsWith('/play/') ? copy('Now playing','正在游玩') : copy('Game arcade','游戏大厅'));
top.prepend(context);
if (studio) {
  document.body.classList.add('studio-open');
  const nav = document.createElement('nav');
  nav.className = 'studio-drawer';
  bind(nav,'aria-label',copy('Creator Studio','创作工作室'));
  const heading = document.createElement('strong');
  text(heading,copy('Studio','工作室'));
  nav.append(heading);
  link(nav,'/create','create',['Create game','创建游戏']);
  link(nav,'/works','works',['My games','我的作品']);
  link(nav,'/create/history','tasks',['Task history','任务记录']);
  rail.after(nav);
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'drawer-toggle';
  text(toggle,copy('Studio menu','工作室菜单'));
  nav.id = 'studio-menu';
  toggle.setAttribute('aria-controls',nav.id);
  toggle.setAttribute('aria-expanded','true');
  toggle.onclick = () => {
    nav.hidden = !nav.hidden;
    document.body.classList.toggle('drawer-closed',nav.hidden);
    toggle.setAttribute('aria-expanded',String(!nav.hidden));
  };
  top.prepend(toggle);
}
async function identity() {
  const res = await fetch('/api/v1/auth/me',{cache:'no-store'});
  if (res.status === 401) return null;
  if (!res.ok) throw Error();
  return (await res.json()).user;
}
async function updateIdentity() {
  try {
    const user = await identity();
    const label = user ? () => user.displayName : copy('Sign in','登录');
    text(account.lastChild,label);
    bind(account,'aria-label',label);
  } catch { /* Account route remains available offline. */ }
}
void updateIdentity();
window.addEventListener('pageshow', e => { if (e.persisted) void updateIdentity(); });
const auth = document.querySelector('.auth-dialog');
if (auth) {
  auth.prepend(top.querySelector('[data-preferences]'));
  auth.showModal();
  auth.addEventListener('cancel', e => { e.preventDefault(); location.assign('/'); });
  const state = document.querySelector('#account');
  new MutationObserver(updateIdentity).observe(state,{attributeFilter:['hidden']});
}
const historyDialog = document.createElement('dialog');
historyDialog.className = 'history-dialog';
historyDialog.innerHTML = '<h2 id="played-title"></h2><p></p><ul></ul><button type="button"></button>';
historyDialog.setAttribute('aria-labelledby','played-title');
document.body.append(historyDialog);
text(historyDialog.firstChild,copy('Play history','游玩历史'));
const close = historyDialog.lastChild;
text(close,copy('Close','关闭'));
close.onclick = () => historyDialog.close();
function entries(id) {
  const rows = JSON.parse(localStorage.getItem('yahaha-played-'+id) || '[]');
  return Array.isArray(rows) ? rows.filter(row => row && uuid.test(row.id) && typeof row.title === 'string') : [];
}
recent.onclick = async e => {
  e.preventDefault();
  const list = historyDialog.querySelector('ul');
  const hint = historyDialog.querySelector('p');
  list.replaceChildren();
  text(hint,copy('Loading…','正在加载…'));
  historyDialog.showModal();
  try {
    const user = await identity();
    const rows = user ? entries(user.id) : [];
    for (const row of rows) {
      const item = document.createElement('li');
      const a = document.createElement('a');
      a.href = '/play/'+row.id;
      a.textContent = row.title;
      item.append(a); list.append(item);
    }
    text(hint,user ? rows.length ? copy('Played on this browser','此浏览器上的游玩记录') : copy('No games played on this browser yet.','此浏览器暂无游玩记录。') : copy('Sign in to see your play history.','登录后可查看自己的游玩历史。'));
  } catch { text(hint,copy('History is unavailable.','暂时无法读取游玩历史。')); }
};
window.addEventListener('yahaha:played',async ({detail}) => {
  try {
    const user = await identity();
    if (user && uuid.test(detail.id)) localStorage.setItem('yahaha-played-'+user.id, JSON.stringify([detail,...entries(user.id).filter(row => row.id !== detail.id)].slice(0,50)));
  } catch { /* Browser storage is optional. */ }
});
