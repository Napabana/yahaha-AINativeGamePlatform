import { preferences, text } from './ui.js';

const account = document.getElementById('account');
const link = document.createElement('a');
link.href = '/admin';
link.hidden = true;
text(link, () => preferences.language === 'zh-CN' ? '打开管理后台' : 'Open admin console');
document.getElementById('logout').before(link);
let check;
function sync() {
  check?.abort();
  link.hidden = true;
  if (account.hidden) return;
  const request = new AbortController();
  check = request;
  fetch('/api/v1/account/admin-access', { signal: AbortSignal.any([request.signal, AbortSignal.timeout(8000)]) })
    .then((response) => { if (!request.signal.aborted && !account.hidden) link.hidden = response.status !== 204; })
    .catch(() => {});
}
new MutationObserver(sync).observe(account, { attributeFilter: ['hidden'] });
window.addEventListener('storage', (event) => { if (event.key === 'yahaha-account-change') sync(); });
sync();
