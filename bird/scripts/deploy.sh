#!/usr/bin/env bash
# Build locally and deploy BirdMonitor to the VPS (systemd).
#
#   DEPLOY_HOST=pc1@103.163.216.32 ./scripts/deploy.sh
#
# Authentication: SSH key if available; otherwise export SSHPASS and the script
# uses `sshpass -e` (the password is also used for the one sudo call that restarts
# the service). Never commit the password.
#
# What it does: npm run build → rsync code + dist (never .env, data/, secrets/) →
# npm ci --omit=dev on the server → install/refresh the systemd unit → restart →
# wait for /api/health.
set -euo pipefail
cd "$(dirname "$0")/.."

HOST="${DEPLOY_HOST:-pc1@103.163.216.32}"
DIR="${DEPLOY_DIR:-/home/pc1/birdmonitor}"
SSH_OPTS=(-o StrictHostKeyChecking=accept-new -o ConnectTimeout=15)

if [ -n "${SSHPASS:-}" ]; then
  command -v sshpass >/dev/null || { echo "Cần sshpass (brew install hudochenkov/sshpass/sshpass)"; exit 1; }
  SSH=(sshpass -e ssh "${SSH_OPTS[@]}")
  RSYNC_RSH="sshpass -e ssh ${SSH_OPTS[*]}"
else
  SSH=(ssh "${SSH_OPTS[@]}")
  RSYNC_RSH="ssh ${SSH_OPTS[*]}"
fi
remote() { "${SSH[@]}" "$HOST" "$@"; }
remote_sudo() {
  if [ -n "${SSHPASS:-}" ]; then
    printf '%s\n' "$SSHPASS" | "${SSH[@]}" "$HOST" "sudo -S -p '' $*"
  else
    "${SSH[@]}" -t "$HOST" "sudo $*"
  fi
}

echo "▸ Build"
npm run build

echo "▸ Đồng bộ code tới $HOST:$DIR"
remote "mkdir -p '$DIR'"
rsync -az --delete \
  --exclude '.git/' --exclude 'node_modules/' --exclude 'ios/' \
  --exclude 'data/' --exclude 'secrets/' --exclude '.env' --exclude '.env.*.local' \
  --exclude '*.p8' --exclude 'coverage/' \
  --include '.env.example' \
  -e "$RSYNC_RSH" ./ "$HOST:$DIR/"

echo "▸ Cài dependencies production"
remote "cd '$DIR' && npm ci --omit=dev --no-audit --no-fund --loglevel=error"

echo "▸ systemd unit"
remote_sudo "install -m 0644 '$DIR/deploy/birdmonitor.service' /etc/systemd/system/birdmonitor.service"
remote_sudo "systemctl daemon-reload"
remote_sudo "systemctl enable birdmonitor >/dev/null 2>&1 || true"
remote_sudo "systemctl restart birdmonitor"

echo "▸ Kiểm tra sức khoẻ"
for i in $(seq 1 20); do
  if remote "curl -fsS http://127.0.0.1:8787/api/health" >/dev/null 2>&1; then
    echo "✓ BirdMonitor đang chạy"
    exit 0
  fi
  sleep 2
done
echo "✗ Dịch vụ chưa lên. Xem log: journalctl -u birdmonitor -n 100 --no-pager"
remote_sudo "journalctl -u birdmonitor -n 40 --no-pager" || true
exit 1
