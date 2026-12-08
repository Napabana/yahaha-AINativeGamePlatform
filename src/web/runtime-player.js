import { preferences, text } from './ui.js';

const localized = (en, zh) => () => preferences.language === 'zh-CN' ? zh : en;

export function mountPlayer(container, frame, { v2, focusGame }) {
  const shell = document.createElement('div');
  shell.className = `runtime-player ${v2 ? 'runtime-v2' : 'runtime-v1'}`;
  const toolbar = document.createElement('div');
  toolbar.className = 'runtime-toolbar';
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.hidden = true;
  toolbar.append(status, toggle);
  shell.append(toolbar, frame);
  container.replaceChildren(shell);

  const madeInert = new Set();
  let expanded = false;
  let disposed = false;
  let changing = false;
  let wasNative = false;
  const native = () => document.fullscreenElement === shell;
  const active = () => native() || expanded;
  const render = () => {
    text(toggle, active() ? localized('Exit fullscreen', '退出全屏') : localized('Fullscreen', '全屏'));
    toggle.setAttribute('aria-pressed', String(active()));
  };
  const focus = () => {
    if (disposed) return;
    frame.focus({ preventScroll: true });
    focusGame();
  };
  function fallback(value) {
    expanded = value;
    shell.toggleAttribute('data-expanded', value);
    document.documentElement.classList.toggle('runtime-overlay-open', value);
    if (value) {
      for (let node = shell; node && node !== document.body; node = node.parentElement) {
        for (const sibling of node.parentElement.children) {
          if (sibling === node || sibling.inert) continue;
          sibling.inert = true;
          madeInert.add(sibling);
        }
      }
    } else {
      for (const sibling of madeInert) sibling.inert = false;
      madeInert.clear();
    }
    text(status, value ? localized('Fullscreen unavailable. Using expanded view.', '无法进入全屏，已切换到扩展视图。') : '');
    render();
  }
  async function change() {
    if (changing || disposed) return;
    changing = true;
    try {
      if (expanded) fallback(false);
      else if (native()) {
        try { await document.exitFullscreen(); }
        catch { text(status, localized('Use your browser’s fullscreen exit.', '请使用浏览器的全屏退出功能。')); }
      } else {
        try {
          if (!shell.requestFullscreen || !document.fullscreenEnabled) throw new Error();
          await shell.requestFullscreen();
        } catch { if (!disposed) fallback(true); }
        if (disposed && native()) void document.exitFullscreen().catch(() => {});
      }
    } finally {
      changing = false;
      if (!disposed) { render(); focus(); }
    }
  }
  function fullscreenChanged() {
    const nowNative = native();
    if (wasNative && !nowNative) {
      text(status, '');
      if (!changing) focus();
    }
    wasNative = nowNative;
    render();
  }
  function dismiss() { if (active()) void change(); }
  function keydown(event) {
    if (event.key === 'Escape' && expanded) { event.preventDefault(); dismiss(); }
  }
  toggle.addEventListener('click', change);
  document.addEventListener('fullscreenchange', fullscreenChanged);
  document.addEventListener('keydown', keydown);
  render();
  return {
    ready() { toggle.hidden = false; },
    dismiss,
    close() {
      if (disposed) return;
      disposed = true;
      document.removeEventListener('fullscreenchange', fullscreenChanged);
      document.removeEventListener('keydown', keydown);
      if (expanded) fallback(false);
      if (native()) void document.exitFullscreen().catch(() => {});
      shell.remove();
    },
  };
}
