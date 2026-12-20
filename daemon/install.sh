#!/bin/sh
# SysMon telemetry daemon installer (macOS launchd / Linux systemd --user).
# Prefers the ultra-lightweight native C binary (~1-2 MB RSS); falls back to Node.js.
# Usage: sh install.sh [path-to-native-binary-or-node]
# Copies the daemon to a durable location (~/.local/share/sysmon/daemon) so the
# service survives worktree/branch changes. Loopback-only; reach via SSH tunnel.
set -eu
SRC="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME/.local/share/sysmon/daemon"
LABEL="com.sysmon.daemon"
PORT="${SYSMON_DAEMON_PORT:-7737}"
OS="$(uname -s)"

mkdir -p "$DEST"

NATIVE_BIN=""
if [ -n "${1:-}" ] && [ -x "${1:-}" ] && [ "$(basename "$1")" = "sysmon-daemon" ]; then
  cp "$1" "$DEST/sysmon-daemon.tmp"
  mv -f "$DEST/sysmon-daemon.tmp" "$DEST/sysmon-daemon"
  chmod 0755 "$DEST/sysmon-daemon"
  NATIVE_BIN="$DEST/sysmon-daemon"
elif [ -x "$SRC/native/sysmon-daemon" ]; then
  cp "$SRC/native/sysmon-daemon" "$DEST/sysmon-daemon.tmp"
  mv -f "$DEST/sysmon-daemon.tmp" "$DEST/sysmon-daemon"
  chmod 0755 "$DEST/sysmon-daemon"
  NATIVE_BIN="$DEST/sysmon-daemon"
elif [ -f "$SRC/native/sysmon-daemon.c" ] && command -v cc >/dev/null 2>&1; then
  echo "Building native sysmon-daemon with $(command -v cc)..."
  if [ "$OS" = "Darwin" ]; then
    cc -Os -Wall -Wextra "$SRC/native/sysmon-daemon.c" -o "$DEST/sysmon-daemon.tmp" -framework IOKit -framework CoreFoundation
    strip -x "$DEST/sysmon-daemon.tmp" 2>/dev/null || true
  else
    cc -Os -s -Wall -Wextra "$SRC/native/sysmon-daemon.c" -o "$DEST/sysmon-daemon.tmp" -lm
  fi
  mv -f "$DEST/sysmon-daemon.tmp" "$DEST/sysmon-daemon"
  chmod 0755 "$DEST/sysmon-daemon"
  NATIVE_BIN="$DEST/sysmon-daemon"
fi

# Copy collector.cjs if present (invoked on-demand by /accounts only, zero idle RAM).
[ -f "$SRC/../app/collector.cjs" ] && cp "$SRC/../app/collector.cjs" "$DEST/collector.cjs"

if [ -n "$NATIVE_BIN" ]; then
  echo "Using native binary: $NATIVE_BIN"
  EXEC_ARRAY="<string>$NATIVE_BIN</string>"
  EXEC_START="$NATIVE_BIN"
else
  find_node() {
    if [ -n "${1:-}" ]; then printf '%s' "$1"; return; fi
    for c in "$HOME/.local/node/bin/node" "$HOME/.homebrew/bin/node" /usr/bin/node /usr/local/bin/node /opt/homebrew/bin/node; do
      [ -x "$c" ] && { printf '%s' "$c"; return; }
    done
    command -v node
  }
  NODE="$(find_node "${1:-}")"
  [ -x "$NODE" ] || { echo "No native compiler or Node.js found" >&2; exit 1; }
  echo "Using node fallback: $NODE"
  cp "$SRC/sysmon-daemon.cjs" "$SRC/ws.cjs" "$DEST/"
  EXEC_ARRAY="<string>$NODE</string><string>$DEST/sysmon-daemon.cjs</string>"
  EXEC_START="$NODE $DEST/sysmon-daemon.cjs"
fi

echo "Daemon installed to durable location: $DEST"

case "$OS" in
  Darwin)
    PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
    mkdir -p "$HOME/Library/LaunchAgents" "$HOME/.local/state/sysmon"
    cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>$EXEC_ARRAY</array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>SYSMON_DAEMON_PORT</key><string>$PORT</string>
    <key>PATH</key><string>$HOME/.local/bin:$HOME/.local/node/bin:$HOME/.homebrew/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$HOME/.local/state/sysmon/daemon.log</string>
  <key>StandardErrorPath</key><string>$HOME/.local/state/sysmon/daemon.err.log</string>
</dict></plist>
PLIST
    launchctl unload "$PLIST" 2>/dev/null || true
    launchctl load "$PLIST"
    echo "Installed and started via launchd: $PLIST"
    ;;
  Linux)
    UNIT="$HOME/.config/systemd/user/sysmon-daemon.service"
    mkdir -p "$HOME/.config/systemd/user"
    cat > "$UNIT" <<UNIT
[Unit]
Description=SysMon telemetry daemon (loopback only)

[Service]
ExecStart=$EXEC_START
Environment=SYSMON_DAEMON_PORT=$PORT
Environment=PATH=%h/.local/bin:%h/.local/node/bin:/usr/local/bin:/usr/bin:/bin
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
UNIT
    systemctl --user daemon-reload
    systemctl --user enable sysmon-daemon.service
    systemctl --user restart sysmon-daemon.service
    # Survive logout (user services stop at last logout without lingering).
    loginctl enable-linger "$USER" 2>/dev/null && echo "Lingering enabled for $USER" || \
      echo "Note: could not enable lingering (needs sudo); the daemon stops when you log out." >&2
    echo "Installed and started via systemd --user: $UNIT"
    ;;
  *) echo "Unsupported platform: $OS" >&2; exit 1 ;;
esac
sleep 1
curl -sf "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && echo "Health check OK on 127.0.0.1:$PORT" || \
  echo "Health check pending; verify with: curl http://127.0.0.1:$PORT/health"
