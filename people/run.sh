#!/bin/bash
# Supervisor: P2P tunnel, capture, web server, reverse SSH tunnel to the VPS,
# hourly retention cleanup. Restarts any piece that dies.
# Usage: nohup caffeinate -is ./run.sh &   (stop: ./stop.sh)
cd "$(dirname "$0")"
set -a; source .env; set +a
export SSL_CERT_FILE="$(./venv/bin/python -m certifi)"
VPS_PORT=${VPS_PORT:-8796}

start_tunnel() {
  ./dh-p2p/target/release/dh-p2p --relay -u "$DAHUA_USER" --password "$DAHUA_PASS" \
    -p 127.0.0.1:1554:554 "$DAHUA_SN" >> p2p.log 2>&1 &
  TUNNEL=$!
}
start_capture() { ./venv/bin/python -u capture.py >> capture.out 2>&1 & CAPTURE=$!; }
start_web() { ./venv/bin/python -u serve.py >> serve.out 2>&1 & WEB=$!; }
# The VPS nginx proxies the public site to its 127.0.0.1:$VPS_PORT, forwarded here.
# A stale session from a previous network may still hold the port: free it first.
start_rtunnel() {
  [ -n "$VPS" ] || return
  # Tunnel sessions show as exactly "sshd: <user>" on the VPS (interactive ones end in @pts/@notty);
  # a dead one from before a sleep or network change keeps the port, so end those first.
  # Note: this also ends any other plain tunnel session of the same VPS user.
  ssh -o BatchMode=yes -o ConnectTimeout=15 "$VPS" "pkill -u \$(id -un) -f \"^sshd: \$(id -un)\$\"" >/dev/null 2>&1; sleep 1
  ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=20 -o ServerAliveCountMax=3 \
    -R "127.0.0.1:$VPS_PORT:127.0.0.1:${PORT:-8090}" "$VPS" >> rtunnel.log 2>&1 &
  RTUNNEL=$!
}

probe() {
  perl -e 'alarm 40; exec @ARGV' ffprobe -v error -timeout 20000000 -rtsp_transport tcp \
    "rtsp://$DAHUA_USER:${DAHUA_PASS//@/%40}@127.0.0.1:1554/cam/realmonitor?channel=1&subtype=1" >/dev/null 2>&1
}

log() { echo "$(date '+%F %T') $*" >> run.log; }

start_tunnel; start_web; start_rtunnel; sleep 10; start_capture

FAILS=0; TICK=0
while sleep 15; do
  TICK=$((TICK + 1))
  if (( TICK % 8 == 0 )); then
    if probe; then FAILS=0; else
      FAILS=$((FAILS + 1))
      if (( FAILS >= 2 )); then log "tunnel unresponsive, restarting"; kill "$TUNNEL" 2>/dev/null; sleep 2; start_tunnel; FAILS=0; fi
    fi
  fi
  if (( TICK % 240 == 0 )); then ./venv/bin/python cleanup.py >> cleanup.log 2>&1 & fi
  kill -0 "$TUNNEL" 2>/dev/null || { log "tunnel died, restarting"; start_tunnel; }
  kill -0 "$CAPTURE" 2>/dev/null || { log "capture died, restarting"; start_capture; }
  kill -0 "$WEB" 2>/dev/null || { log "web died, restarting"; start_web; }
  if [ -n "$VPS" ] && ! kill -0 "$RTUNNEL" 2>/dev/null; then log "reverse tunnel down, reconnecting"; start_rtunnel; fi
done
