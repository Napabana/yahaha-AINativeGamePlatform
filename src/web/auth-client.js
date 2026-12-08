import { errorCopy, preferences, t, text } from './ui.js';

const byId = (id) => document.getElementById(id);
const title = byId('panel-title');
const status = byId('status');
const retry = byId('retry');
const logout = byId('logout');
const oauth = byId('oauth');
const oauthContext = byId('oauth-context');
const unconfigured = byId('oauth-unconfigured');
const forms = { login: byId('login'), register: byId('register') };
const modes = byId('sign-in-modes');
const activationPage = location.pathname === '/auth/activate';
const copy = (en, zh) => () => preferences.language === 'zh-CN' ? zh : en;
for (const [id, labels] of Object.entries({
  'mode-label': ['Sign in as', '登录身份'],
  'mode-user': ['Regular user', '普通用户'],
  'mode-admin': ['Administrator', '管理员'],
  'mode-hint': ['Administrator sign-in requires an account with existing access.', '请使用已有管理权限的账号登录。'],
  'registration-note': ['Public registration creates a regular user account.', '公开注册仅创建普通用户账号。'],
  'admin-link': ['Admin console', '管理后台'],
  'oauth-title': ['Google and GitHub', 'Google 和 GitHub'],
  activate: ['Activate account', '激活账号'],
})) text(byId(id), copy(...labels));

const oauthCopy = {
  login: ['Sign in with {provider}', '使用 {provider} 登录'],
  register: ['Sign up with {provider}', '使用 {provider} 注册'],
  admin: ['Sign in with {provider}', '使用 {provider} 登录'],
  link: ['Link {provider}', '绑定 {provider}'],
  firstUse: ['First time with a provider? This creates a regular account. To connect an existing email account, sign in to it first.',
    '首次使用第三方登录将创建普通账号。若要绑定已有邮箱账号，请先登录该账号。'],
  adminHint: ['Use a provider already linked to an administrator account.', '请使用已绑定到管理员账号的第三方账号。'],
  linkHint: ['Connect a provider to this account so you can use it to sign in.', '绑定第三方账号，方便下次登录。'],
  checking: ['Checking provider availability…', '正在检查第三方登录是否可用…'],
  linkedProvider: ['{provider} is linked.', '已绑定 {provider}。'],
  network: ['Could not check provider availability. Use email or reload to try again.', '无法检查第三方登录是否可用。请使用邮箱或刷新重试。'],
  unavailable: ['This sign-in provider is unavailable.', '此登录提供方暂不可用。'],
  failed: ['Could not complete provider sign-in or linking. Start again.', '无法完成第三方登录或绑定。请重试。'],
  denied: ['Authorization was cancelled.', '已取消授权。'],
  conflict: ['This connection conflicts with an existing link.', '此次绑定与现有绑定冲突。'],
  'admin-denied': ['Administrator sign-in requires a provider linked to an administrator account. Choose Regular user for ordinary sign-in.',
    '管理员登录需要已绑定管理员账号的第三方账号。普通账号请选择「普通用户」登录。'],
};
const localized = (key, provider = '') => () => copy(...oauthCopy[key])().replace('{provider}', provider);
const selectedAdmin = () => forms.login.elements.mode.value === 'admin';
const controls = Object.entries({ google: 'Google', github: 'GitHub' }).map(([name, label]) => ({
  name, label, button: byId(`oauth-${name}`), detail: byId(`oauth-${name}-status`),
}));
let view = null;
let providerRequest = 0;
let starting = false;

function accountChanged() {
  try { localStorage.setItem('yahaha-account-change', crypto.randomUUID()); }
  catch { /* Private pages also check the session when focused. */ }
}

function message(translation, error = false) {
  text(status, translation);
  status.toggleAttribute('data-error', error);
}

async function auth(action, options) {
  const response = await fetch(`/api/v1/auth/${action}`, {
    credentials: 'same-origin', signal: AbortSignal.timeout(12_000), ...options,
  });
  const data = response.status === 204 ? null : await response.json();
  if (!response.ok) {
    throw Object.assign(new Error(data?.error?.message ?? ''), {
      status: response.status, code: data?.error?.code,
    });
  }
  return data;
}

const submitJSON = (action, body) => auth(action, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

function renderProvider(control, detail, available = false) {
  control.available = available;
  control.button.disabled = !available;
  control.button.setAttribute('aria-describedby', detail === 'unconfigured' ? 'oauth-unconfigured' :
    detail ? control.detail.id : 'oauth-context');
  control.detail.hidden = !detail || detail === 'unconfigured';
  if (!control.detail.hidden) text(control.detail, localized(detail, control.label));
}

async function showProviders(mode) {
  view = mode;
  const request = ++providerRequest;
  oauth.hidden = !mode;
  unconfigured.hidden = true;
  if (!mode) return;
  const hint = mode === 'link' ? 'linkHint' : mode === 'admin' ? 'adminHint' : 'firstUse';
  text(oauthContext, localized(hint));
  for (const control of controls) {
    text(control.button, localized(mode, control.label));
    renderProvider(control, 'checking');
  }
  let providers;
  try {
    ({ providers } = await auth('oauth/providers'));
    if (!Array.isArray(providers)) throw new Error('Missing provider status');
  } catch {
    if (request === providerRequest) {
      for (const control of controls) renderProvider(control, 'network');
    }
    return;
  }
  if (request !== providerRequest) return;
  for (const control of controls) {
    const provider = providers.find((item) => item?.name === control.name);
    if (!provider || typeof provider.available !== 'boolean') renderProvider(control, 'network');
    else if (!provider.available) {
      unconfigured.hidden = false;
      renderProvider(control, 'unconfigured');
    } else if (mode === 'link' && provider.linked) renderProvider(control, 'linkedProvider');
    else renderProvider(control, null, true);
  }
}

for (const control of controls) {
  control.button.addEventListener('click', async () => {
    if (starting || !view || !control.available) return;
    starting = true;
    let navigating = false;
    const request = providerRequest;
    const action = view === 'link' ? 'link' : view === 'admin' ? 'login?mode=admin' : 'login';
    for (const option of controls) option.button.disabled = true;
    try {
      const { authorizationUrl } = await auth(`oauth/${control.name}/${action}`, { method: 'POST' });
      if (request === providerRequest) {
        location.assign(authorizationUrl);
        navigating = true;
      }
    } catch (error) {
      if (request === providerRequest) {
        message(localized(error.code === 'OAUTH_UNAVAILABLE' ? 'unavailable' : 'failed'), true);
        if (error.code === 'OAUTH_UNAVAILABLE') void showProviders(view);
      }
    } finally {
      starting = navigating;
      if (!navigating && request === providerRequest) {
        for (const option of controls) option.button.disabled = !option.available;
      }
    }
  });
}

function showForm(mode, focus = false) {
  text(title, mode === 'register' ? 'registerTitle' : 'signIn');
  byId('account').hidden = true;
  byId('admin-link').hidden = true;
  showProviders(mode === 'login' && selectedAdmin() ? 'admin' : mode);
  for (const [name, form] of Object.entries(forms)) form.hidden = name !== mode;
  message('');
  if (focus) title.focus();
}

function showAccount(user, operator, focus = false) {
  text(title, () => t('welcome', { name: user.displayName }));
  for (const form of Object.values(forms)) form.hidden = true;
  showProviders('link');
  text(byId('identity'), user.email.endsWith('@oauth.accounts.invalid') ?
    copy('Provider account · No email on file', '第三方账号 · 未设置邮箱') : () => user.email);
  byId('admin-link').hidden = operator !== true;
  byId('account').hidden = false;
  message('signedIn');
  if (focus) title.focus();
}

modes.addEventListener('change', () => {
  showProviders(selectedAdmin() ? 'admin' : 'login');
  message('');
});
for (const button of document.querySelectorAll('[data-mode]')) {
  button.addEventListener('click', () => {
    const password = button.form.elements.password;
    password.value = '';
    password.dispatchEvent(new Event('input', { bubbles: true }));
    if (button.dataset.mode === 'login') forms.login.elements.mode.value = 'user';
    showForm(button.dataset.mode, true);
  });
}
for (const [action, form] of Object.entries(forms)) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const buttons = Array.from(form.querySelectorAll('button'));
    if (buttons[0].disabled) return;
    const body = Object.fromEntries(new FormData(form));
    buttons.forEach((button) => { button.disabled = true; });
    modes.disabled = true;
    showProviders(null);
    message(action === 'login' ? 'signingIn' : 'creatingAccount');
    try {
      const { user, operator, redirectTo } = await submitJSON(action, body);
      accountChanged();
      form.reset();
      if (body.mode === 'admin' && redirectTo === '/admin') {
        location.assign('/admin');
        return;
      }
      showAccount(user, operator, true);
    } catch (error) {
      showProviders(action === 'login' && selectedAdmin() ? 'admin' : action);
      message(() => error.code === 'ADMIN_SIGN_IN_DENIED' && preferences.language === 'zh-CN'
        ? '此账号没有管理员权限。请选择「普通用户」登录。' : errorCopy(error, 'authUnreachable'), true);
    } finally {
      modes.disabled = false;
      buttons.forEach((button) => { button.disabled = false; });
      if (!form.hidden) buttons[0].focus();
    }
  });
}

logout.addEventListener('click', async () => {
  logout.disabled = true;
  showProviders(null);
  message('signingOut');
  try {
    await auth('logout', { method: 'POST' });
    accountChanged();
    forms.login.elements.mode.value = 'user';
    showForm('login', true);
    message('signedOut');
  } catch (error) {
    showProviders('link');
    message(() => errorCopy(error, 'logoutFailed'), true);
  } finally {
    logout.disabled = false;
    if (!byId('account').hidden) logout.focus();
  }
});

const oauthResult = activationPage ? null : new URLSearchParams(location.search).get('oauth');
if (oauthResult !== null) history.replaceState(null, '', '/auth');
let displayedResult = false;
async function refresh() {
  retry.hidden = true;
  message('sessionChecking');
  let operator;
  try {
    const session = await auth('me?access=1');
    operator = session.operator;
    if (!displayedResult && ['signed-in', 'admin-signed-in'].includes(oauthResult)) accountChanged();
    if (!displayedResult && oauthResult === 'admin-signed-in' && operator === true) {
      location.replace('/admin');
      return;
    }
    showAccount(session.user, operator);
  } catch (error) {
    if (error.status === 401) {
      if (['admin-denied', 'admin-signed-in'].includes(oauthResult)) forms.login.elements.mode.value = 'admin';
      showForm('login');
    } else {
      message('sessionFailed', true);
      retry.hidden = false;
      return;
    }
  }
  if (!displayedResult) {
    if (['unavailable', 'failed', 'denied', 'conflict', 'admin-denied'].includes(oauthResult)) {
      message(localized(oauthResult), oauthResult !== 'denied');
    } else if (oauthResult === 'admin-signed-in' && operator === false) message(localized('admin-denied'), true);
    else if (oauthResult !== null && view !== 'link') message(localized('failed'), true);
    // In the account view, confirmed link status is reported by /oauth/providers.
  }
  displayedResult = true;
}

async function activateAccount() {
  // Fragments stay out of the HTTP URL, and this removes the fragment from the address bar.
  let token = location.hash.slice(1);
  history.replaceState(null, '', '/auth/activate');
  const activationTitle = copy('Administrator activation', '激活管理员账号');
  text(byId('welcome'), activationTitle);
  text(document.querySelector('title'), () => `${activationTitle()} | Yahaha`);
  text(byId('intro'), copy('Set your password for the invited email address.', '为受邀邮箱设置你的密码。'));
  text(title, copy('Set up your account', '设置你的账号'));
  message(copy('Checking invitation…', '正在检查邀请…'));
  const back = byId('activation-back');
  back.hidden = false;
  const form = byId('activation');
  const submit = byId('activate');
  const activationError = (error) => () => {
    if (preferences.language === 'zh-CN') {
      if (error.code === 'OPERATOR_INVITE_INVALID') return '激活链接无效、已过期或已使用。请联系管理员获取新链接。';
      if (error.code === 'EMAIL_EXISTS') return '该邮箱已注册。请联系管理员为现有账号授权。';
    }
    return errorCopy(error, 'authUnreachable');
  };
  try {
    const { email } = await submitJSON('operator-activation/inspect', { token });
    byId('activation-email').value = email;
    form.hidden = false;
    message('');
  } catch (error) {
    message(activationError(error), true);
    return;
  }
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      await submitJSON('operator-activation', { token, ...Object.fromEntries(new FormData(form)) });
      token = '';
      form.reset();
      form.hidden = true;
      message(copy('Account activated. Return to sign in and choose Administrator.', '账号已激活。请返回登录并选择「管理员」。'));
      back.focus();
    } catch (error) {
      if ([409, 410].includes(error.status)) {
        token = '';
        form.reset();
        form.hidden = true;
        back.focus();
      }
      message(activationError(error), true);
    } finally { submit.disabled = false; }
  });
}

if (activationPage) void activateAccount();
else {
  retry.addEventListener('click', refresh);
  window.addEventListener('pageshow', (event) => { if (event.persisted) location.reload(); });
  window.addEventListener('focus', async () => {
    if (byId('account').hidden) return;
    try {
      const { operator } = await auth('me?access=1');
      byId('admin-link').hidden = operator !== true;
    } catch { byId('admin-link').hidden = true; }
  });
  void refresh();
}
