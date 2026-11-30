#!/usr/bin/env bash
# Builds dist/account-switcher-<version>.zip containing only what the extension needs (no tests, tools, docs).
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(node -p "require('./manifest.json').version")
mkdir -p dist
out="dist/account-switcher-${version}.zip"
rm -f "$out"
zip -r "$out" manifest.json background.js lib.js backup.js i18n.js psl-data.js popup.html popup.js options.html options.js icons _locales -x '*.DS_Store'
echo "built $out"
