#!/usr/bin/env bash
# Run on the Pi 4 (Raspberry Pi OS): turns the USB webcam into rtsp://<pi>:8554/cam for HomeCam.
#   sudo bash setup-pi-camera.sh
# and keeps a reverse SSH tunnel to the VPS (VPS 127.0.0.1:8555 -> Pi :8554), no Tailscale.
# The script prints a public key: add it to the VPS once (see homecam-tunnel.service).
set -euo pipefail
VER=v1.9.3
cd "$(dirname "$0")"

systemctl is-active --quiet linh-dia-viet-agent && {
  echo "linh-dia-viet-agent đang chạy và giữ camera: sudo systemctl disable --now linh-dia-viet-agent"; exit 1; }

apt-get update -qq && apt-get install -y -qq ffmpeg v4l-utils curl
case "$(uname -m)" in
  aarch64) ARCH=arm64v8 ;;
  armv7l)  ARCH=armv7 ;;
  *) echo "Kiến trúc lạ: $(uname -m)"; exit 1 ;;
esac
tmp=$(mktemp -d)
curl -fsSL "https://github.com/bluenviron/mediamtx/releases/download/${VER}/mediamtx_${VER}_linux_${ARCH}.tar.gz" | tar -xz -C "$tmp"
install -m 755 "$tmp/mediamtx" /usr/local/bin/mediamtx
install -m 644 mediamtx.yml /usr/local/etc/mediamtx.yml
rm -rf "$tmp"

cat > /etc/systemd/system/mediamtx.service <<UNIT
[Unit]
Description=mediamtx: USB webcam -> RTSP :8554/cam (HomeCam)
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/local/bin/mediamtx /usr/local/etc/mediamtx.yml
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now mediamtx
sleep 5
echo "Webcam:"; v4l2-ctl --list-devices || true
echo "Thử luồng (5 giây):"
ffmpeg -loglevel error -rtsp_transport tcp -i rtsp://127.0.0.1:8554/cam -t 5 -f null - && echo "OK: rtsp://127.0.0.1:8554/cam"

# Reverse tunnel to the VPS, as the normal Pi account (not root).
PI_USER=${SUDO_USER:-pi}
PI_HOME=$(getent passwd "$PI_USER" | cut -d: -f6)
KEY="$PI_HOME/.ssh/homecam_tunnel"
if [ ! -f "$KEY" ]; then
  sudo -u "$PI_USER" mkdir -p "$PI_HOME/.ssh"
  sudo -u "$PI_USER" ssh-keygen -q -t ed25519 -N "" -C homecam-pi -f "$KEY"
fi
sed "s/^User=PI_USER/User=$PI_USER/" homecam-tunnel.service > /etc/systemd/system/homecam-tunnel.service
systemctl daemon-reload
systemctl enable --now homecam-tunnel
echo
echo "Thêm dòng sau vào ~/.ssh/authorized_keys của pc1 trên VPS (chỉ cho mở đúng cổng 8555):"
echo "restrict,port-forwarding,permitlisten=\"127.0.0.1:8555\" $(cat "$KEY.pub")"
echo "Rồi trên VPS thử: ffmpeg -rtsp_transport tcp -i rtsp://127.0.0.1:8555/cam -t 5 -f null -"
