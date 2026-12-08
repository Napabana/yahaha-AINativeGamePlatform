import { bind, preferences, text } from './ui.js';

const label = () => preferences.language === 'zh-CN' ? '管理员管理' : 'Administrator management';
text(document.getElementById('manage-operators'), label);
bind(document.getElementById('operator-nav'), 'aria-label', label);
