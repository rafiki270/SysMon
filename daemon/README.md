# SysMon telemetry daemon

Ultra-lightweight native C daemon (`daemon/native/sysmon-daemon.c`, ~1–3 MB RSS,
zero external dependencies, direct OS kernel APIs) with a Node.js fallback
(`daemon/sysmon-daemon.cjs`). Samples the local machine every ~2.5 s (CPU, GPU,
memory, disk, uptime, top process, 60 s CPU/GPU history) and serves it over
WebSocket. The SysMon app reaches it through an SSH tunnel; no LAN port is ever
exposed.

## Security

- Binds to **127.0.0.1:7737 only** — a non-loopback `SYSMON_HOST` override is
  refused.
- Rejects WebSocket upgrades that carry a browser `Origin` header, so
  unrelated websites cannot read local process data.
- Caps queued output for slow readers and drops them rather than growing
  memory.
- Read-only: it samples and serves metrics, nothing else.

## Install / uninstall

macOS (launchd) and Linux (systemd --user):

```sh
sh daemon/install.sh [path-to-node]
sh daemon/uninstall.sh
```

The installer copies the daemon to the durable location
`~/.local/share/sysmon/daemon` and points the service there, so the source
worktree can be cleaned up afterwards. If no Node path is given it probes
`~/.local/node/bin/node`, `/usr/bin/node` and `command -v node`.

- macOS: `~/Library/LaunchAgents/com.sysmon.daemon.plist` (starts at login).
- Linux: `~/.config/systemd/user/sysmon-daemon.service` (starts at login;
  `loginctl enable-linger` keeps it alive without a session).

For a headless Linux server, run `sh daemon/install-system.sh` as root instead.
It installs a system service under `/opt/sysmon-daemon` with a dynamic,
unprivileged user and starts at boot. The WebSocket still binds only to
`127.0.0.1:7737`; connect through an outbound SSH tunnel from the app.

On Windows (ROG Ally, Maxis, Minis), run:

```powershell
powershell -ExecutionPolicy Bypass -File daemon\install-windows.ps1
```

It installs `C:\ProgramData\SysMon\sysmon-daemon.exe` and registers a persistent
`SysMon-Daemon` startup task under `NT AUTHORITY\SYSTEM` (battery-safe, always
running regardless of which user is logged in).

Default port 7737 (`SYSMON_DAEMON_PORT` override), loopback only.

## Check

```sh
curl -s http://127.0.0.1:7737/health
```

Manual tunnel (what the app does automatically):

```sh
ssh -N -T -L 127.0.0.1:17380:127.0.0.1:7737 umac@umac.local
```

## Deployment note

Source deployments on the machines use dedicated git worktrees/branches;
`git status` before any change, never touch unrelated dirty projects. The
running copy is always the durable `~/.local/share/sysmon/daemon` install.
