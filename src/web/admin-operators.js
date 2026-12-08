import { getJSON } from './preview-client.js';
import { bind, errorCopy, preferences, text } from './ui.js';

const $ = (id) => document.getElementById(id);
const endpoint = '/api/v1/admin/operators';
const L = (en, zh) => preferences.language === 'zh-CN' ? zh : en;
const copy = (en, zh) => () => L(en, zh);
const dialog = $('confirm-dialog');
const content = $('operator-content');
const status = $('status');
const roster = $('operators');
const linkBox = $('invite-result');
const linkField = $('activation-link');
const actions = {
  grant: ['Grant administrator access', '授予管理员权限'],
  invite: ['Create activation link', '创建激活链接'],
  revoke: ['Revoke access', '撤销权限'],
};
const pageTitle = ['Administrator management', '管理员管理'];
const workspace = ['Operations', '运营工作台'];
for (const [id, labels] of Object.entries({
  'workspace-label': workspace,
  'overview-link': ['Operations overview', '运营概览'],
  'management-link': pageTitle,
  'page-title': pageTitle,
  'audit-link': ['Audit history', '审计记录'],
  'active-title': ['Active administrators', '有效管理员'],
  'name-heading': ['Name', '昵称'],
  'email-heading': ['Email', '邮箱'],
  'access-heading': ['Access', '权限'],
  'last-note': ['At least one administrator must remain active.', '至少保留一位有效管理员。'],
  'grant-title': ['Add an existing account', '添加现有账号'],
  'grant-help': ['Enter the exact email of an account you’ve verified.', '请输入已核实的现有账号的完整邮箱。'],
  'grant-action': actions.grant,
  'invite-title': ['Invite a new administrator', '邀请新管理员'],
  'invite-help': ['Send a one-time link. The recipient sets their own password.', '分享一次性链接，由受邀人设置自己的密码。'],
  'invite-action': actions.invite,
  'link-title': ['Activation link', '激活链接'],
  'link-label': ['Private link', '私密链接'],
  'copy-link': ['Copy link', '复制链接'],
  'hide-link': ['Hide link', '隐藏链接'],
  cancel: ['Cancel', '取消'],
  confirm: ['Confirm', '确认'],
})) text($(id), copy(...labels));
text(document.querySelector('title'), () => `${L(...pageTitle)} | Yahaha`);
bind($('management-nav'), 'aria-label', copy(...workspace));

let busy = false;
let items = [];
const controls = () => content.querySelectorAll('button[type="submit"], [data-revoke]');
function setBusy(value) {
  busy = value;
  for (const button of controls()) button.disabled = busy || (button.hasAttribute('data-revoke') && items.length < 2);
}
function notify(message = '', isError = false) {
  text(status, message);
  status.toggleAttribute('data-error', isError);
}
function failure(error) {
  const zh = {
    OPERATOR_REQUIRED: '此账号没有管理员权限。',
    OPERATOR_ACCOUNT_NOT_FOUND: '没有匹配该邮箱的账号。若要创建新账号，请使用邀请。',
    ALREADY_OPERATOR: '此账号已是管理员。',
    LAST_OPERATOR: '请先添加另一位有效管理员，再撤销最后一位管理员的权限。',
    OPERATOR_STATE_CHANGED: '此账号已不再是有效管理员。',
    EMAIL_EXISTS: '该邮箱已注册。请通过「添加现有账号」授予权限。',
  };
  return () => preferences.language === 'zh-CN' && Object.hasOwn(zh, error.code) ? zh[error.code] : errorCopy(error);
}

function cell(row, value) {
  const td = row.insertCell();
  td.append(value);
  return td;
}
async function loadRoster() {
  ({ items } = await getJSON(endpoint));
  roster.replaceChildren();
  for (const { id, email, displayName } of items) {
    const row = roster.insertRow();
    cell(row, displayName);
    cell(row, email);
    const revoke = document.createElement('button');
    revoke.type = 'button';
    revoke.dataset.revoke = '';
    text(revoke, copy(...actions.revoke));
    bind(revoke, 'aria-label', copy(`Revoke access for ${email}`, `撤销 ${email} 的权限`));
    revoke.addEventListener('click', () => void change('revoke', email, { userId: id }));
    cell(row, revoke);
  }
  $('last-note').hidden = items.length > 1;
  content.hidden = false;
  setBusy(busy);
}

function ask(action, email) {
  dialog.returnValue = '';
  text($('confirm-title'), copy(...actions[action]));
  const descriptions = {
    grant: [`Grant full administrator access to the existing account ${email}?`, `要为现有账号 ${email} 授予完整管理员权限吗？`],
    invite: [`Create an administrator invitation for ${email}? Any previous link for this email will stop working.`, `要为 ${email} 创建管理员邀请吗？该邮箱之前的链接将失效。`],
    revoke: [`Revoke administrator access for ${email}? The account can still sign in as a regular user.`, `要撤销 ${email} 的管理员权限吗？该账号仍可作为普通用户登录。`],
  };
  text($('confirm-target'), copy(...descriptions[action]));
  dialog.showModal();
  return new Promise((resolve) => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true }));
}

function hideLink() {
  linkField.value = '';
  linkBox.hidden = true;
}
function showLink({ activationPath, expiresAt }, email) {
  if (!/^\/auth\/activate#[A-Za-z0-9_-]{43}$/.test(activationPath)) throw new Error('Invalid activation path');
  linkField.value = new URL(activationPath, location.origin).href;
  text($('link-help'), () => {
    const end = new Date(expiresAt).toLocaleString(preferences.language);
    return L(`Share only with ${email}. Expires ${end}. This link is shown once.`, `仅分享给 ${email}。有效期至 ${end}。此链接仅显示一次。`);
  });
  linkBox.hidden = false;
  linkField.focus();
}
async function change(action, email, payload, form) {
  if (busy || dialog.open || !(await ask(action, email))) return;
  setBusy(true);
  notify(copy('Saving…', '正在保存…'));
  if (action === 'invite') hideLink();
  try {
    const result = await getJSON(`${endpoint}/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, confirmed: true }) });
    form?.reset();
    if (result.self) {
      hideLink();
      location.assign('/auth');
      return;
    }
    if (action === 'invite') showLink(result, email);
    else await loadRoster();
    const saved = {
      grant: ['Administrator access granted.', '已授予管理员权限。'],
      invite: ['Activation link created.', '激活链接已创建。'],
      revoke: ['Administrator access revoked.', '管理员权限已撤销。'],
    };
    notify(copy(...saved[action]));
  } catch (error) {
    if ([401, 403].includes(error.status)) {
      hideLink();
      roster.replaceChildren();
      content.hidden = true;
    }
    notify(failure(error), true);
  } finally { setBusy(false); }
}
for (const action of ['grant', 'invite']) {
  const form = $(action);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const email = form.elements.email.value.trim().toLowerCase();
    void change(action, email, { email }, form);
  });
}
$('copy-link').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(linkField.value);
    notify(copy('Link copied.', '链接已复制。'));
  } catch {
    linkField.select();
    notify(copy('Copy the selected link.', '请复制已选中的链接。'));
  }
});
$('hide-link').addEventListener('click', () => { hideLink(); $('invite-action').focus(); });
window.addEventListener('pagehide', hideLink);
window.addEventListener('pageshow', (event) => { if (event.persisted) location.reload(); });
notify(copy('Loading…', '正在加载…'));
try { await loadRoster(); notify(); }
catch (error) { notify(failure(error), true); }
