#!/bin/sh
# Builds, validates and packs the Stream Deck plugin into
# dist/com.worktracker.today.streamDeckPlugin (double-click to install).
set -eu
cd "$(dirname "$0")"

PLUGIN=com.worktracker.today.sdPlugin

command -v streamdeck >/dev/null 2>&1 || { echo "Elgato CLI missing: npm i -g @elgato/cli" >&2; exit 1; }

npm ci
npm run build
streamdeck validate "$PLUGIN"
mkdir -p dist
streamdeck pack "$PLUGIN" --output dist --force
ls -l dist/*.streamDeckPlugin
