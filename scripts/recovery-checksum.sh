#!/usr/bin/env bash
# One checksum of what the recovery scripts in a folder do, comments and blank lines aside:
#
#   scripts/recovery-checksum.sh [SCRIPTS-FOLDER]       (default: this one)
#
# scripts/deploy.sh runs an older commit's recovery scripts only when their checksum is in main's
# scripts/recovery-accepted.txt. These are the scripts its `run` starts, and what those read.
#
# Exit codes: 0 printed, 1 a script is missing.
set -uo pipefail
DIR=${1:-$(dirname "${BASH_SOURCE[0]}")}
for f in restore.sh rebuild.sh smoke-restore.sh smoke-rebuild.sh installation.sh scratch-table.sh; do
  [[ -s "$DIR/$f" ]] || { echo "recovery-checksum: no $f in $DIR" >&2; exit 1; }
done
for f in restore.sh rebuild.sh smoke-restore.sh smoke-rebuild.sh installation.sh scratch-table.sh; do
  echo "== $f"
  grep -vE '^[[:space:]]*(#|$)' "$DIR/$f"
done | sha256sum | cut -d' ' -f1
