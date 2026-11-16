#!/bin/bash
# Mirror the last KEEP_DAYS days of captures (and the stats log) to the VPS viewer.
cd "$(dirname "$0")"
set -a; source .env; set +a
[ -n "$VPS" ] || exit 0   # e.g. VPS=user@host in .env
DEST=${DEST:-peoplemonitor}
KEEP_DAYS=${KEEP_DAYS:-7}
[ -d captures ] || exit 0
excl=()
for d in captures/20??-??-??; do
  [ -d "$d" ] || continue
  day=$(basename "$d")
  if [[ "$day" < "$(date -v-"$KEEP_DAYS"d +%F)" ]]; then excl+=(--exclude "/$day/"); fi
done
rsync -az --delete --delete-excluded --exclude index.html "${excl[@]}" -e "ssh -o BatchMode=yes -o ConnectTimeout=15" \
  captures/ "$VPS:$DEST/captures/" && \
rsync -az -e "ssh -o BatchMode=yes -o ConnectTimeout=15" capture.log "$VPS:$DEST/capture.log"
