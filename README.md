# Account Switcher

A Chromium (Manifest V3) extension for switching between several logins of the same website with one click,
by swapping saved cookie snapshots. Works in Chrome, Edge, Brave and other Chromium browsers.

> **Languages:** the UI is available in English and Chinese (简体中文) and follows the browser's UI language
> (English is the fallback). Strings live in `_locales/<lang>/messages.json`.

## Security and privacy — read this first

- **Saved accounts are live login sessions.** Snapshots are stored **unencrypted** in `chrome.storage.local`
  (same trust level as any cookie-export tool). Anyone with access to your browser profile or to an unencrypted
  backup file can use those sessions. Don't share or commit them.
- **Backups are as sensitive as your passwords.** The options page can export all accounts to JSON. Set a passphrase
  to encrypt the file (PBKDF2-SHA256, 600,000 iterations, AES-256-GCM); without one the file is plain text.
  A lost passphrase cannot be recovered.
- **Everything stays local.** The extension makes no network requests, has no analytics or telemetry, loads no
  remote code, and only its own pages can talk to its background worker.
- Use it only with accounts you own, and check the terms of service of the sites you use it with.

## What it does

- Saves the cookies of the site you are on as a named account, and switches between saved accounts (the tab reloads).
- Scope is the **registrable domain** (`example.com`, `example.co.uk`; computed with the bundled Public Suffix List,
  so `a.github.io` and `b.github.io` stay separate).
- Switching affects **all tabs of that site**, so it is not for using two accounts side by side.
- Only cookies are swapped by default. Per-site **localStorage sync** is optional (only open tabs of the site are reachable).

## Screenshots

The popup (left) and its account menu (right), then the settings page. These screenshots use test data only.

![Popup and account menu](docs/screenshots/popup-menu-en.png)

![Settings page](docs/screenshots/settings-en.png)

<details>
<summary>中文界面截图 (Chinese UI)</summary>

![弹窗与账号菜单](docs/screenshots/popup-menu-zh.png)

![设置页](docs/screenshots/settings-zh.png)

</details>

## Download

A packaged zip is available on the project's page:
[hacktech.top/archives/account-switcher-extension.html](https://hacktech.top/archives/account-switcher-extension.html)
(the download link there is shown after you leave a comment). You can also build the zip yourself from source with
`npm run package`, see below.

## Install (from source)

1. Download or clone this repository.
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, select this folder.
3. Pin the toolbar icon. Shortcuts can be changed at `chrome://extensions/shortcuts`.

A packaged zip (no tests or docs) can be built with `npm run package` (output in `dist/`).

## Usage

| Action | What it does |
| --- | --- |
| Save current login | Saves the account you are logged in to right now. |
| ＋ New account | Saves the current state, clears the site's cookies, so you can log in to another account. |
| Click an account | Switches to it. Changes are auto-saved while an account is active. |
| Clear cookies | Keeps the current login (in the active account, or auto-stashed), wipes the site's cookies. Optional checkbox also wipes localStorage / IndexedDB / Cache Storage. |
| ✎ / ⋯ menu | Rename; colour, emoji, note, pin; group; history; delete. |
| Search box | Filters by account name, site or group. Keyboard: type to search, ↑↓ select, Enter switch, Esc clear/close. |
| `Alt+Shift+→` / `Alt+Shift+←` | Cycle through the current site's accounts. |
| Right-click a link → Open link with account | Opens the link after switching to the chosen account. |
| Options page | Backup export/import (merge-only, strictly validated), per-site localStorage sync, storage usage. |

Groups merge several domains (e.g. `zoho.com` and `zohocloud.ca`) under one display name; switching is still per domain.

## Data safety

Live cookies are never touched before the data is persisted. Switching writes the target cookies first and removes
leftovers afterwards, and verifies that nothing it just restored was deleted. Switching to the already-active account
is a no-op. Autosave ignores logout-like shrinkage and keeps up to 3 older snapshots when the live login looks like a
different account (↺ button). Deleted accounts go to a 5-item trash. Switch / clear / new account / delete offer an undo
button. Failures show a red "!" badge and a dismissible banner. Imported data cannot write cookies to a site other
than the one it is filed under.

## Permissions

| Permission | Why |
| --- | --- |
| `cookies` + host access `<all_urls>` | Read and write cookies of whichever site you switch accounts on. The site list is not known in advance, so a fixed host list is not possible. |
| `storage`, `unlimitedStorage` | Store account snapshots and settings locally (snapshots can be large). |
| `scripting` | Optional localStorage sync: read/replace localStorage of open tabs of the site. |
| `browsingData` | The optional "also wipe localStorage/IndexedDB/Cache Storage" checkbox. |
| `contextMenus` | The "open link with account" menu. |

## Limitations

- Not possible in MV3: several simultaneous accounts of one site in one browser profile.
- Partitioned (CHIPS) cookies are included, in every partition, for cookies whose domain belongs to the site. Not covered:
  partitioned cookies set by *other* domains while this site is the top-level page (e.g. a third-party widget on it).
  On Chrome older than 119 only unpartitioned cookies are read.
- With localStorage sync on, switching to an account that never had storage saved clears the open tabs' localStorage.
- The auto-save debounce uses a timer in the service worker; if the browser kills the worker mid-wait, the last few
  cookie changes may not be saved.

## Development

```bash
npm test          # unit tests with mocked chrome APIs (node >= 18)
npm run e2e       # real Chromium via Playwright: pip install playwright && python3 -m playwright install chromium
npm run package   # dist/account-switcher-<version>.zip
node tools/build-psl.mjs public_suffix_list.dat > psl-data.js   # refresh the bundled Public Suffix List
```

The e2e script copies the extension to a temp dir and adds test-only hooks there; project sources are not modified,
and it uses a throw-away browser profile. See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE). `psl-data.js` is derived from the Public Suffix List and remains under MPL-2.0, see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Security reports: see [SECURITY.md](SECURITY.md).
