#!/usr/bin/env bash
# Configure the Android phone over USB. See scripts/setup-device.ts for details.
set -euo pipefail
cd "$(dirname "$0")/.."
if ! command -v node >/dev/null 2>&1; then
  echo "Cần Node.js >= 20 (https://nodejs.org hoặc: brew install node / apt install nodejs)" >&2
  exit 1
fi
[ -d node_modules ] || npm install --no-audit --no-fund
exec npx tsx scripts/setup-device.ts "$@"
