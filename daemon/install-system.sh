#!/bin/sh
# Install the loopback-only telemetry daemon as a persistent Linux system service.
# Prefers the native C binary (~1 MB RSS); falls back to Node.js.
# Run as root: sh daemon/install-system.sh [path-to-native-binary-or-node]
set -eu

[ "$(id -u)" -eq 0 ] || { echo 'Run as root' >&2; exit 1; }
SRC="$(cd "$(dirname "$0")" && pwd)"
DEST=/opt/sysmon-daemon
UNIT=/etc/systemd/system/sysmon-daemon.service

install -d -m 0755 "$DEST"

EXEC_START=""
if [ -n "${1:-}" ] && [ -x "${1:-}" ] && [ "$(basename "$1")" = "sysmon-daemon" ]; then
  install -m 0755 "$1" "$DEST/sysmon-daemon.tmp"
  mv -f "$DEST/sysmon-daemon.tmp" "$DEST/sysmon-daemon"
  EXEC_START="$DEST/sysmon-daemon"
elif [ -x "$SRC/native/sysmon-daemon" ]; then
  install -m 0755 "$SRC/native/sysmon-daemon" "$DEST/sysmon-daemon.tmp"
  mv -f "$DEST/sysmon-daemon.tmp" "$DEST/sysmon-daemon"
  EXEC_START="$DEST/sysmon-daemon"
elif [ -f "$SRC/native/sysmon-daemon.c" ] && command -v cc >/dev/null 2>&1; then
  cc -Os -s -Wall -Wextra "$SRC/native/sysmon-daemon.c" -o "$DEST/sysmon-daemon.tmp" -lm
  chmod 0755 "$DEST/sysmon-daemon.tmp"
  mv -f "$DEST/sysmon-daemon.tmp" "$DEST/sysmon-daemon"
  EXEC_START="$DEST/sysmon-daemon"
else
  NODE="${1:-$(command -v node)}"
  [ -x "$NODE" ] || { echo "Node.js is not executable: $NODE" >&2; exit 1; }
  install -m 0644 "$SRC/sysmon-daemon.cjs" "$SRC/ws.cjs" "$DEST/"
  EXEC_START="$NODE $DEST/sysmon-daemon.cjs"
fi

cat > "$UNIT" <<EOF
[Unit]
Description=SysMon telemetry daemon (loopback only)
After=network.target

[Service]
Type=simple
DynamicUser=yes
ExecStart=$EXEC_START
Restart=always
RestartSec=3
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
EOF
chmod 0644 "$UNIT"
systemctl daemon-reload
systemctl enable sysmon-daemon.service
systemctl restart sysmon-daemon.service
curl -fsS --retry 5 --retry-connrefused --retry-delay 1 http://127.0.0.1:7737/health
