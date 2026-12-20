# SysMon

SysMon shows machine telemetry and AI account usage. The Electron desktop app and
the Flutter Android and iOS apps read from the same independently running server.

## Run the server

Node.js 24 or later is required. Install with `npm ci` and run `npm run server`
under the user account that owns the provider sign-ins. The desktop app also
starts a local server if needed. Quitting the desktop app leaves the server running.

The dashboard API defaults to `http://127.0.0.1:7740`. To connect another device,
start the server with these environment variables:

| Variable | Value |
|----------|-------|
| `SYSMON_DASHBOARD_HOST` | `0.0.0.0` for the LAN listener |
| `SYSMON_DASHBOARD_CERT` | Path to the server TLS certificate in PEM format |
| `SYSMON_DASHBOARD_KEY` | Path to the matching private key |
| `SYSMON_DASHBOARD_PUBLIC_URL` | HTTPS IPv4 origin that clients can reach, for example `https://192.168.1.229:7740` |
| `SYSMON_DASHBOARD_NETWORK_CIDRS` | Comma-separated IPv4 networks allowed to read the dashboard and manage its accounts, for example `192.168.1.0/24` |
| `SYSMON_USERDATA` | Optional directory for configuration and the owner-only access tokens |

SysMon advertises eligible LAN servers through Bonjour as `_sysmon-board._tcp`.
Clients use the only server they find or let you choose one in **SET**. They
save its IPv4 address, HTTPS port and certificate fingerprint for later
connections, including when discovery is unavailable. For Twingate, make the
advertised IPv4 address and TCP port reachable as a Resource. The server checks
the TCP peer address against the configured networks. For a Twingate
connection that peer is the Connector.

For an independently managed service, use your OS service manager to run
`node app/server.cjs` with the same environment.

SysMon groups Kimi readings when the Kimi profile identifies the same account.
The card lists each computer that shares the subscription. For an additional
computer or T3 source that cannot report its own profile, the server owner can
link it in `accounts.json` under `kimiLinks`. Each entry contains the private
profile fingerprint (`identity`), optional machine IDs (`hosts`) and optional
T3 source account IDs (`sources`). A link takes effect after SysMon verifies the
profile on the host reading it. Emails and fingerprints stay out of the dashboard.

## Architecture

- `app/server.cjs` owns polling, account configuration, and the dashboard and MCP endpoints.
- `app/main.cjs` and `app/renderer/` manage the desktop window, tray and board.
- `mobile/` contains the Flutter app. Phones use portrait. Android tablets and iPads
  use the desktop grid in landscape and stack panels in portrait.
  On **AI**, tap the active tab again or use **SET → AI account order** to
  switch between provider order and the soonest upcoming quota reset. The app
  saves the choice on the device. Signed-out accounts appear last in either
  order. Cards with three gauges span two columns. Kimi uses two gauges and
  lists any additional quota windows below them.
- `app/monitor.cjs`, `app/collector.cjs` and `app/link.cjs` collect telemetry and quotas.
  Failed reads keep the last good reading with a stale status. Machines never
  reached remain offline.
- `daemon/` contains the separate host telemetry daemon. It binds
  `127.0.0.1:7737`. Remote desktop telemetry uses the existing SSH tunnel.

## Hosts

| Host      | OS      | SSH target                                                   | Metrics source     |
|-----------|---------|--------------------------------------------------------------|--------------------|
| Minis     | Windows | `ondre@Minis.local` / `ondre@192.168.1.165`                  | native daemon over SSH |
| dictator  | macOS   | `dictator@dictator.local` / `dictator@192.168.1.229`         | native daemon (or local) |
| umac      | Linux   | `umac@umac.local` / `umac@192.168.1.192`                     | native daemon over SSH |
| Maxis     | Windows | `ondre@Maxis.local` / `ondre@192.168.1.90`                   | native daemon over SSH |
| Liberator | macOS   | `pro@liberator.local` / `pro@192.168.1.182`                  | native daemon over SSH |
| ROG Ally  | Windows | `ondre@rog.lan` / `ondre@192.168.1.226`                      | native daemon over SSH |
| build1    | Linux   | `root@build1.unlikeotherai.com` / `root@195.242.153.21`      | native daemon over SSH |
| Staging   | Linux   | `nessie-hetzner` / `root@178.105.82.46`                      | native daemon over SSH |
| server1   | Linux   | `server@server1.local` / `server@192.168.1.230`              | native daemon / Python fallback |
| server2   | Linux   | `server@server2.local` / `server@192.168.1.116`              | native daemon / Python fallback |

Each machine shows its name and OS icon. Linux hosts use Tux, with the Ubuntu
logo for Ubuntu. The reported distribution takes precedence over the host
configuration. The offline icons come from Font Awesome Free 7 (CC BY 4.0).
The mobile Linux and Ubuntu icons are raster copies of the desktop SVGs.
Offline machines (such as Liberator and ROG Ally when powered off) remain
explicitly `offline` with `—` values until reachable. Offline machines and
machines unseen for 15 minutes or more are greyed out and sorted below
available machines on both desktop and mobile.

## AI accounts and usage

SysMon discovers provider instances and subscription quota sources from the
local T3 Code server. On the host it uses the `t3` CLI to obtain a short-lived
session with `orchestration:read` and `diagnostics:read`. Set `T3CODE_HOME`
or `SYSMON_T3_CLI` if T3 uses a different local directory or launcher.

The **AI** screen shows each published quota window, plus the last 30 days of
tokens and priced cost by provider and model from T3 Code's usage report.
Models with incomplete pricing are marked. If T3 has no quota for an existing
default account, SysMon uses its host quota reader when a reading is available.
Provider credentials and T3 sessions stay on the server.

Use **SET** on either client to enable or hide discovered accounts, change their
labels, add or remove a host quota reader, and refresh or pause account polls.
These choices persist in the server's `accounts.json`.

## Controls

- Layout switch (top right: `1a` radial / `1b` bars / `1c` numerals / `AI` accounts / `SET` settings) persists via IPC settings and survives restart.
- **Auto-flip**: alternates between your chosen performance screen (`1a`, `1b`, or `1c`) and the `AI` accounts screen every **5 seconds** by default, pausing automatically whenever the pointer hovers over the screen or while on the Settings screen. Configure the interval (or disable it) from the `SET` screen.
- **Machine order**: drag and drop machine panels with a mouse on desktop, or long-press and drag them on mobile/tablet, to reorganize machines across `1a`, `1b`, and `1c`. Custom order is saved locally and synced through the SysMon server (`accounts.json`), while unavailable machines always remain sorted below available ones.
- `Esc` / `F11` toggle fullscreen; tray menu offers display selection, "Show on second display", MCP endpoint copy, autostart, and quit.

## MCP server + mDNS

The full monitor state (every machine metric and CPU/GPU history, every AI
account quota window) is served read-only over MCP Streamable HTTP at
`http://<lan-ip>:7738/mcp` (`get_stats`, `get_machines`, `get_accounts`).
See [docs/MCP.md](docs/MCP.md).

## Development

```sh
npm ci
npm test              # unit tests (node --test)
npm run test:flows    # Playwright Electron flows (xvfb-run on Linux CI)
npm run pack          # electron-builder --dir
npm run dist          # Windows portable, macOS dmg+dir, Linux AppImage+dir

cd mobile
flutter analyze
flutter test
flutter build apk
flutter build ios
```
