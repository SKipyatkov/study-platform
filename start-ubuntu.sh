#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  echo 'Установите Node.js 22.16 или новее в ветке 22 вместе с npm.' >&2
  exit 1
fi
exec npm run local
