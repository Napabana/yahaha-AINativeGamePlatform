const byId = (id) => document.getElementById(id);
const title = byId('panel-title');
const status = byId('status');
const retry = byId('retry');
const logout = byId('logout');
const forms = { login: byId('login'), register: byId('register') };
const workspace = location.pathname === '/create';

function message(text, error = false) {
  status.textContent = text;
  status.toggleAttribute('data-error', error);
}

async function auth(action, options) {
  const response = await fetch(`/api/v1/auth/${action}`, {
    credentials: 'same-origin', signal: AbortSignal.timeout(12_000), ...options,
  });
  const data = response.status === 204 ? null : await response.json();
  if (!response.ok) {
    const error = new Error(data?.error?.message || 'Could not complete the request.');
    error.status = response.status;
    throw error;
  }
  return data;
}

function showForm(mode, focus = false) {
  title.textContent = mode === 'register' ? 'Create your account' : 'Sign in';
  byId('account').hidden = true;
  byId('oauth').hidden = false;
  for (const [name, form] of Object.entries(forms)) form.hidden = name !== mode;
  message('');
  if (focus) title.focus();
}

function showAccount(user, focus = false) {
  title.textContent = `Welcome, ${user.displayName}`;
  for (const form of Object.values(forms)) form.hidden = true;
  byId('oauth').hidden = true;
  byId('identity').textContent = user.email;
  byId('workspace').hidden = !workspace;
  byId('create').hidden = workspace;
  byId('account').hidden = false;
  message('You’re signed in.');
  if (focus) title.focus();
}

for (const button of document.querySelectorAll('[data-mode]')) {
  button.addEventListener('click', () => {
    button.form.elements.password.value = '';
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
    message(action === 'login' ? 'Signing in…' : 'Creating your account…');
    try {
      const { user } = await auth(action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      form.reset();
      showAccount(user, true);
    } catch (error) {
      message(error.status ? error.message : 'Could not reach the service. Try again.', true);
    } finally {
      buttons.forEach((button) => { button.disabled = false; });
      if (!form.hidden) buttons[0].focus();
    }
  });
}

logout.addEventListener('click', async () => {
  logout.disabled = true;
  message('Signing out…');
  try {
    await auth('logout', { method: 'POST' });
    if (workspace) location.replace('/auth');
    else {
      showForm('login', true);
      message('You’re signed out.');
    }
  } catch (error) {
    message(error.status ? error.message : 'Could not sign out. Try again.', true);
  } finally {
    logout.disabled = false;
    if (!byId('account').hidden) logout.focus();
  }
});

async function refresh() {
  retry.hidden = true;
  message('Checking your session…');
  try {
    const { user } = await auth('me');
    showAccount(user);
  } catch (error) {
    if (error.status === 401) {
      if (workspace) location.replace('/auth');
      else showForm('login');
    } else {
      message('Could not check your session. Try again.', true);
      retry.hidden = false;
    }
  }
}
retry.addEventListener('click', refresh);
window.addEventListener('pageshow', (event) => { if (event.persisted) location.reload(); });
refresh();
