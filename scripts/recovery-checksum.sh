#!/usr/bin/env bash
# One checksum of the recovery scripts in a folder, byte for byte:
#
#   scripts/recovery-checksum.sh [SCRIPTS-FOLDER]       (default: this one)
#
# scripts/deploy.sh runs an older commit's recovery scripts only when their checksum is in main's
# scripts/recovery-accepted.txt. These are the scripts its `run` starts, and every script those
# read or start. Comments and blank lines count: a blank line can change what a script does.
#
# Exit codes: 0 printed, 1 a script is missing or cannot be read.
set -uo pipefail
FILES=(restore.sh rebuild.sh smoke-restore.sh smoke-rebuild.sh installation.sh scratch-table.sh log-names.sh verify-archiver-iam.sh)
DIR=${1:-$(dirname "${BASH_SOURCE[0]}")}
sums=''
for f in "${FILES[@]}"; do
  [[ -s "$DIR/$f" ]] && sum=$(sha256sum < "$DIR/$f") || { echo "recovery-checksum: cannot read $f in $DIR" >&2; exit 1; }
  sums+="$f ${sum%% *}"$'\n'
done
printf '%s' "$sums" | sha256sum | cut -d' ' -f1
