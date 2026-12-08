// Run before styles are loaded so the first paint uses the selected theme.
(() => {
  const root = document.documentElement;
  const dark = matchMedia('(prefers-color-scheme: dark)');
  const keys = { language: 'yahaha-language', theme: 'yahaha-theme' };
  const allowed = { language: ['en', 'zh-CN'], theme: ['light', 'dark'] };
  const choices = {};
  const listeners = new Set();
  function read(name) {
    try {
      const value = localStorage.getItem(keys[name]);
      return allowed[name].includes(value) ? value : undefined;
    } catch { return undefined; }
  }
  function refresh() {
    const language = choices.language ?? (/^zh(?:-|$)/i.test(navigator.language) ? 'zh-CN' : 'en');
    const theme = choices.theme ?? (dark.matches ? 'dark' : 'light');
    const languageChanged = root.lang !== language;
    const themeChanged = root.dataset.theme !== theme;
    root.lang = language;
    root.dataset.theme = theme;
    if (languageChanged || themeChanged) {
      for (const listener of listeners) listener({ language, theme, languageChanged, themeChanged });
    }
  }
  for (const name of Object.keys(keys)) choices[name] = read(name);
  refresh();
  dark.addEventListener('change', refresh);
  window.addEventListener('languagechange', refresh);
  window.addEventListener('storage', ({ key, storageArea }) => {
    // A session-storage event must not override a local preference.
    try { if (storageArea !== localStorage) return; } catch { return; }
    for (const name of Object.keys(keys)) {
      if (key === keys[name] || key === null) choices[name] = read(name);
    }
    refresh();
  });
  window.yahahaPreferences = Object.freeze({
    get language() { return root.lang; },
    get theme() { return root.dataset.theme; },
    set(name, value) {
      if (!Object.hasOwn(allowed, name) || !allowed[name].includes(value)) return;
      choices[name] = value;
      try { localStorage.setItem(keys[name], value); } catch { /* Keep the choice for this page. */ }
      refresh();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
})();
