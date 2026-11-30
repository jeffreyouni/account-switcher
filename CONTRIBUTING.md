# Contributing

- Run `npm test` (unit, mocked chrome APIs) before sending a change; run `npm run e2e` when touching cookie,
  storage, scripting or UI code (needs `pip install playwright && python3 -m playwright install chromium`).
- No build step and no runtime dependencies: plain ES modules loaded directly by the extension.
- Never add network requests, remote code, `eval` / `innerHTML` with dynamic data, or new permissions without
  discussing it first; this extension handles login sessions.
- Never commit real cookies, backup files or screenshots showing account data. Tests use fake values and `*.localhost` / `*.test` hosts.
  Screenshots in `docs/screenshots/` must use fake `example.*` data only.
- UI strings live in `_locales/<lang>/messages.json` (`en` is the default, `zh_CN` is complete). Never hard-code
  user-visible text: use `t('key', ...subs)` from `i18n.js` in code and `data-i18n*` attributes in HTML. Add a key to
  **every** locale; a new language is a new `_locales/<code>/messages.json`.
- Errors thrown by the core are `AppError` (`i18n.js`) with a stable `code`; branch on `err.code`, never on message text.
- `psl-data.js` is generated: change `tools/build-psl.mjs` and regenerate instead of editing by hand.
