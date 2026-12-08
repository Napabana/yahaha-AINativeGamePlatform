import { getJSON } from './preview-client.js';
import { preferences, text } from './ui.js';

const copy = (en, zh) => () => preferences.language === 'zh-CN' ? zh : en;
text(document.getElementById('my-works'), copy('My Works', '我的作品'));
text(document.getElementById('open-history'), copy('Task history', '任务记录'));
const manage = document.getElementById('manage-versions');
const publish = document.getElementById('publish');
const help = document.getElementById('publish-help');
const panel = document.getElementById('version');
text(manage, copy('Manage versions in My Works', '在我的作品中管理版本'));
const id = /^\/create\/tasks\/([a-f0-9-]{36})(?:\/preview)?$/.exec(location.pathname)?.[1];
const scope = new AbortController();
const options = { signal: AbortSignal.any([scope.signal, AbortSignal.timeout(20_000)]) };
help.hidden = publish.hidden = true;
async function refresh() {
  if (panel.hidden || !id || scope.signal.aborted) return;
  try {
    const { result } = await getJSON(`/api/v1/tasks/${id}`, options);
    if (!result || scope.signal.aborted) return;
    const work = await getJSON(`/api/v1/owner/games/${result.gameId}`, options);
    if (scope.signal.aborted) return;
    const initialRelease = work.revision === 0 && work.status === 'draft' &&
      work.versions.some((version) => version.id === result.versionId && version.number === 1);
    help.hidden = publish.hidden = !initialRelease;
  } catch { /* The general My Works link remains available. */ }
}
const observer = new MutationObserver(() => void refresh());
observer.observe(panel, { attributeFilter: ['hidden'] });
window.addEventListener('pagehide', () => { scope.abort(); observer.disconnect(); });
void refresh();
