import { discoveryMessages } from './discovery-messages.js';
import { messages as commonMessages } from './messages.js';

const messages = { ...commonMessages, ...discoveryMessages };
export const preferences = window.yahahaPreferences;

export function t(key, values = {}) {
  const pair = Object.hasOwn(messages, key) ? messages[key] : messages.requestFailed;
  return pair[preferences.language === 'zh-CN' ? 1 : 0].replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '');
}

const bindings = new WeakMap();
const staticAttributes = [
  ['data-i18n', 'textContent'],
  ['data-i18n-label', 'aria-label'],
  ['data-i18n-placeholder', 'placeholder'],
];

function render(node, property, value) {
  if (property === 'textContent') {
    if (node.textContent !== value) node.textContent = value;
  } else if (node.getAttribute(property) !== value) node.setAttribute(property, value);
}

// Only explicitly bound platform text is refreshed. Elements and form values stay in place.
export function bind(node, property, copy) {
  let properties = bindings.get(node);
  if (!properties) {
    properties = new Map();
    bindings.set(node, properties);
    node.setAttribute('data-ui-copy', '');
  }
  const getText = typeof copy === 'function' ? copy : () => copy ? t(copy) : '';
  properties.set(property, getText);
  render(node, property, getText());
}

export const text = (node, copy) => bind(node, 'textContent', copy);

function localizePage() {
  for (const [attribute, property] of staticAttributes) {
    for (const node of document.querySelectorAll(`[${attribute}]`)) {
      if (!bindings.get(node)?.has(property)) render(node, property, t(node.getAttribute(attribute)));
    }
  }
  for (const node of document.querySelectorAll('[data-ui-copy]')) {
    for (const [property, getText] of bindings.get(node) ?? []) render(node, property, getText());
  }
}

const switcher = document.querySelector('[data-preferences]');
if (switcher) {
  const languageButton = document.createElement('button');
  languageButton.type = 'button';
  languageButton.id = 'language-toggle';
  languageButton.addEventListener('click', () => preferences.set('language', preferences.language === 'en' ? 'zh-CN' : 'en'));
  const themeButton = document.createElement('button');
  themeButton.type = 'button';
  themeButton.id = 'theme-toggle';
  themeButton.addEventListener('click', () => preferences.set('theme', preferences.theme === 'light' ? 'dark' : 'light'));
  switcher.append(languageButton, themeButton);
  function renderControls() {
    const english = preferences.language === 'en';
    render(languageButton, 'textContent', english ? '简体中文' : 'English');
    languageButton.lang = english ? 'zh-CN' : 'en';
    // The destination language is both the visible and spoken label.
    render(themeButton, 'textContent', t(preferences.theme === 'light' ? 'darkTheme' : 'lightTheme'));
  }
  renderControls();
  preferences.subscribe(renderControls);
}

localizePage();
preferences.subscribe(({ languageChanged }) => { if (languageChanged) localizePage(); });

const invalidFields = new Map();
document.addEventListener('invalid', ({ target }) => {
  const { validity, minLength } = target;
  if (validity.customError) return;
  const key = validity.valueMissing ? 'requiredField' : validity.typeMismatch ? 'invalidEmail' : validity.tooShort ? 'shortField' : 'invalidField';
  const message = () => t(key, { min: minLength });
  invalidFields.set(target, message);
  target.setCustomValidity(message());
}, true);
for (const event of ['input', 'change', 'reset']) {
  document.addEventListener(event, ({ target }) => {
    for (const field of invalidFields.keys()) {
      if (field === target || field.form === target || !field.isConnected) {
        field.setCustomValidity('');
        invalidFields.delete(field);
      }
    }
  });
}
preferences.subscribe(({ languageChanged }) => {
  if (!languageChanged) return;
  for (const [field, message] of invalidFields) {
    if (field.isConnected) field.setCustomValidity(message());
    else invalidFields.delete(field);
  }
});

export const uiError = (key) => Object.assign(new Error(), { uiKey: key });

// API codes are platform-owned. Keep the original API copy for English and IDs verbatim.
export function errorCopy(error, fallback = 'requestFailed') {
  if (error?.uiKey) return t(error.uiKey);
  if (error?.status || error?.code) {
    const key = `error.${error.code}`;
    const detailKey = `${key}:${error.message}`;
    if (preferences.language === 'en' && error.message) return error.message;
    if (Object.hasOwn(messages, detailKey)) return t(detailKey);
    if (error.code === 'INVALID_INPUT') {
      const range = /^Use (\d+) to (\d+) characters\.$/.exec(error.message);
      if (range) return `请输入 ${range[1]} 至 ${range[2]} 个字符。`;
    }
    if (Object.hasOwn(messages, key)) return t(key);
  }
  return t(fallback);
}
