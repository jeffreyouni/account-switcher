# Changelog

## 0.1.0

First public version (not yet released, so everything below ships together).

- Save / switch / rename / delete accounts per registrable domain (bundled Public Suffix List); popup lists accounts of all sites; groups, search, keyboard navigation, colour / emoji / note / pin.
- Data safety: persist before touching live cookies; write-then-clean switching with verification; no-op when switching to the active account; logout-aware autosave with 3-step history; 5-item trash; undo buttons; error badge and banner.
- Partitioned (CHIPS) cookies are snapshotted with their `partitionKey`.
- Optional per-site localStorage sync; expiry hints; `Alt+Shift+←/→` cycling; "open link with account" context menu.
- Options page: JSON backup export/import with optional PBKDF2-SHA256 (600k) + AES-256-GCM encryption, strict validation, merge-only import.
- i18n: UI strings live in `_locales` (`en` default, `zh_CN`); language follows the browser UI language. Default account names (`Account N`) and the `(imported)` suffix are created in the current language and stored as ordinary names.
- Errors are `AppError` with a stable `code` instead of being recognised by message text.
- Hardening before publication: background worker accepts messages only from the extension's own pages, own-property action lookup, backup data re-validated in the worker, name length capped in the core library, import passphrase cleared after use, unused `tabs` permission removed.
- Repository: MIT `LICENSE` (copyright HackTech.top), `THIRD_PARTY_NOTICES.md` for the MPL-2.0 Public Suffix List data, `SECURITY.md` (security@ contact), `CONTRIBUTING.md`, `package.json` scripts (`test`, `e2e`, `package`), `tools/package.sh` builds `dist/account-switcher-<version>.zip`; README has screenshots (`docs/screenshots/`, test data only) and a download link.
- Manifest: `homepage_url` and `author.email` added.
- Tests: 36 real-browser checks (Playwright) plus mocked unit tests.
