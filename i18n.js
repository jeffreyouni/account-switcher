// Thin wrapper over chrome.i18n (strings live in _locales/<lang>/messages.json) plus the typed
// error used across the extension. The language follows the browser UI language.

export const t = (key, ...subs) => {
  try {
    return chrome.i18n.getMessage(key, subs.map(String)) || key;
  } catch {
    return key;
  }
};

// Errors carry a stable `code` so callers never have to match on (translated) message text.
// The message is the localized string `err_<code>`.
export class AppError extends Error {
  constructor(code, ...subs) {
    super(t('err_' + code, ...subs));
    this.name = 'AppError';
    this.code = code;
  }
}

// Fills static markup: data-i18n -> textContent, data-i18n-title -> title, data-i18n-placeholder -> placeholder.
export function applyI18n(root = document) {
  for (const el of root.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of root.querySelectorAll('[data-i18n-title]')) el.title = t(el.dataset.i18nTitle);
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) el.placeholder = t(el.dataset.i18nPlaceholder);
  try {
    document.documentElement.lang = chrome.i18n.getUILanguage();
  } catch {
    /* keep the lang from the markup */
  }
}
