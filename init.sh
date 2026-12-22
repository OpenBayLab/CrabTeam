#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"

for pkg in agent client hub webui; do
  pnpm --dir "$ROOT/$pkg" install --frozen-lockfile
done
