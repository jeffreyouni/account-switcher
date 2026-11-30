#!/bin/bash
# Real-browser end-to-end tests: loads the extension into Playwright's Chromium and drives the real
# chrome.cookies / storage / scripting / contextMenus APIs and the popup + options pages.
# Needs: python3 with `playwright` and its Chromium installed (`python3 -m playwright install chromium`).
# The extension is copied to a temp dir and given two test hooks (globalThis.L / globalThis.B) so the
# scripts can call internals from the service worker; the project sources are not modified.
set -euo pipefail
here="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
cp -r "$here"/manifest.json "$here"/background.js "$here"/lib.js "$here"/backup.js "$here"/i18n.js "$here"/psl-data.js \
      "$here"/popup.html "$here"/popup.js "$here"/options.html "$here"/options.js "$here"/icons "$here"/_locales "$tmp/"
printf '\nglobalThis.L = L;\nglobalThis.B = { buildMenus, cycle, updateBadge };\n' >> "$tmp/background.js"
python3 "$here/test/e2e/flows.py" "$tmp"
python3 "$here/test/e2e/ui.py" "$tmp"
