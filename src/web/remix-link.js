import { getJSON } from './preview-client.js';
import { preferences, text } from './ui.js';

const gameId = location.pathname.split('/')[2];
const remix = document.getElementById('remix-game');
const provenance = document.getElementById('game-provenance');
const edit = document.createElement('a');
edit.hidden = true;
remix.before(edit);
const copy = (en, zh) => () => preferences.language === 'zh-CN' ? zh : en;
text(remix, copy('Remix as a new game', '混编为新游戏'));
remix.href = `/remix/${gameId}`;
let revision = 0;
async function refreshActions() {
  const request = ++revision;
  edit.hidden = remix.hidden = true;
  try {
    const info = await getJSON(`/api/v1/games/${gameId}/player-actions`);
    if (request !== revision) return;
    if (info.owner) {
      const work = `/works/${gameId}`;
      edit.href = info.canEdit ? `${work}/edit/${info.versionId}` : work;
      text(edit, info.canEdit ? copy('Edit my game', '编辑我的游戏') : copy('Manage in My Works', '前往我的作品管理'));
      edit.hidden = false;
    }
    remix.hidden = !info.canRemix;
  } catch { /* The links remain hidden while access cannot be confirmed. */ }
}
async function refreshProvenance() {
  if (!provenance) return;
  provenance.hidden = true;
  provenance.replaceChildren();
  try {
    const { provenance: source } = await getJSON(`/api/v1/games/${gameId}/provenance`, { credentials: 'omit' });
    if (!source) return;
    const label = document.createElement(source.gameId ? 'a' : 'span');
    if (source.gameId) label.href = `/play/${source.gameId}`;
    text(label, source.kind === 'remix' ? copy('Remix of a Yahaha game', '混编自 Yahaha 游戏') : copy('Edited version', '编辑版本'));
    provenance.replaceChildren(label);
    provenance.hidden = false;
  } catch { /* Missing provenance does not prevent play. */ }
}
window.addEventListener('pageshow', (event) => {
  if (event.persisted) { void refreshActions(); void refreshProvenance(); }
});
window.addEventListener('storage', (event) => { if (event.key === 'yahaha-account-change') void refreshActions(); });
void refreshActions();
void refreshProvenance();
