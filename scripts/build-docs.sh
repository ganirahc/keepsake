#!/usr/bin/env bash
# Copies the website version of Keepsake into docs/ (the folder GitHub Pages serves).
# Run this after changing anything in keepsake-extension/, then commit and push.
set -euo pipefail
cd "$(dirname "$0")/.."
SRC=keepsake-extension
rm -rf docs && mkdir -p docs/icons
for f in theme.css library.css config.js store.js sync.js library.js account.js; do cp "$SRC/$f" "docs/$f"; done
cp "$SRC/library.html" docs/index.html
cp "$SRC"/icons/*.png docs/icons/
touch docs/.nojekyll
echo "docs/ updated: $(ls docs | wc -l) entries"
