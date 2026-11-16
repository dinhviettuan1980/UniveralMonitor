#!/usr/bin/env bash
# BirdMonitor health report. See scripts/doctor.ts for details.
set -euo pipefail
cd "$(dirname "$0")/.."
exec npx tsx scripts/doctor.ts "$@"
