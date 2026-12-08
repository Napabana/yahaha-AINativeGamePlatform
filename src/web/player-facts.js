import { getJSON } from './preview-client.js';
import { preferences, text } from './ui.js';

const container = document.getElementById('player-facts');
const id = document.querySelector('[data-game]').dataset.game;
const labels = {
  en: ['Game details', 'Setting and overview', 'Gameplay', 'Controls', 'Win conditions (tested scenarios)', 'Loss conditions (tested scenarios)', 'Published bundle', 'Not available', 'bytes', 'Includes assets', 'No assets included', 'Details could not be loaded.'],
  'zh-CN': ['游戏详情', '背景与概述', '玩法', '操作', '胜利条件（已验证场景）', '失败条件（已验证场景）', '已发布游戏包', '暂无', '字节', '包含素材', '不包含素材', '无法加载游戏详情。'],
};
const copy = (index) => labels[preferences.language][index];
const heading = document.createElement('h2');
text(heading, () => copy(0));
container.append(heading);

function render(facts) {
  const list = document.createElement('dl');
  const fields = [facts.setting, facts.gameplay, facts.controls, facts.winScenarios, facts.lossScenarios,
    facts.bundle && (() => `${new Intl.NumberFormat(preferences.language).format(facts.bundle.bytes)} ${copy(8)} · ${copy(facts.bundle.includesAssets ? 9 : 10)}`)];
  fields.forEach((value, index) => {
    const term = document.createElement('dt');
    const description = document.createElement('dd');
    text(term, () => copy(index + 1));
    if (Array.isArray(value) && value.length) {
      const items = document.createElement('ul');
      for (const item of value) {
        const line = document.createElement('li');
        if (index === 2) text(line, () => `${item.key} · ${preferences.language === 'zh-CN' ? item.zh : item.en}`);
        else line.textContent = item;
        items.append(line);
      }
      description.append(items);
    } else {
      text(description, typeof value === 'function' ? value : () => typeof value === 'string' && value ? value : copy(7));
    }
    list.append(term, description);
  });
  container.replaceChildren(heading, list);
}

async function load() {
  try { render(await getJSON(`/api/v1/games/${id}/player-details`)); }
  catch {
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    text(status, () => copy(11));
    container.replaceChildren(heading, status);
  }
}
window.addEventListener('pageshow', (event) => { if (event.persisted) void load(); });
void load();
