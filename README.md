# SysMon

Full-screen operations board (Electron) for eight machines and a dedicated AI
accounts screen covering nine accounts. Dark green ops-board styling, three
machine-only layouts (`1a` radial rows, `1b` bar columns, `1c` big numerals
with real 60 s CPU and GPU sparklines), one dedicated `AI` accounts screen,
unified date/clock header, and system tray.

## Architecture

- `app/` — Electron main process, preload bridge, monitor, collector, link.
  - `main.cjs` — window/display placement, tray, IPC.
  - `monitor.cjs` — aggregates machine telemetry + account readings; failed
    reads preserve the last valid reading as **stale**; hosts never reached
    stay **offline**. No fabricated values.
  - `collector.cjs` — T3-matching per-provider account readers and local
    machine metrics. Runs locally for the machine the app is on, or over SSH
    stdin on the remote hosts (no remote install needed for accounts).
  - `link.cjs` — SSH tunnel management to the remote telemetry daemons
    (loopback-to-loopback, reconnect/backoff, stale watchdog).
- `daemon/` — tiny dependency-free Node telemetry daemon (CPU/GPU/mem/disk/
  uptime/top process every ~3 s, 60 s CPU/GPU history) serving WebSocket on
  **127.0.0.1:7737 only**. See `daemon/README.md`.
- `app/renderer/` — the four screens (`1a`, `1b`, `1c`, `AI`). Values are
  inserted with `textContent`/`createElement` only; remote strings are never
  treated as markup.

## Hosts

| Host      | OS      | SSH target                                                   | Metrics source     |
|-----------|---------|--------------------------------------------------------------|--------------------|
| Minis     | Windows | `ondre@Minis.local` / `ondre@192.168.1.165`                  | collector over SSH |
| dictator  | macOS   | `dictator@dictator.local` / `dictator@192.168.1.229`         | daemon (or local)  |
| umac      | Linux   | `umac@umac.local` / `umac@192.168.1.192`                     | daemon (or local)  |
| Maxis     | Windows | `ondre@Maxis.local` / `ondre@192.168.1.90`                   | collector over SSH |
| Liberator | macOS   | `pro@liberator.local` / `pro@192.168.1.182`                  | daemon / collector |
| ROG Ally  | Windows | `ondre@192.168.1.231`                                        | collector over SSH |
| build1    | Linux   | `root@build1.unlikeotherai.com` / `root@195.242.153.21`      | collector over SSH |
| Staging   | Linux   | `nessie-hetzner` / `root@178.105.82.46`                      | daemon over SSH    |

Every machine is labelled by name beside its OS icon (Windows, Apple, Linux).
Offline machines (such as Liberator and ROG Ally when powered off) remain
explicitly `offline` with `—` values until reachable.

## AI accounts screen (T3 usage process)

All AI accounts live on the dedicated **AI** screen (`layout: 'accounts'`),
removed from the three machine layouts (`1a`, `1b`, `1c`):

1. **Codex** (`dictator`, `minis`) — `codex app-server` JSON-RPC `account/rateLimits/read`.
2. **Claude** (`dictator`, `minis`) — `claude` CLI stream-json `get_usage` control request (same process as T3, handling `seven_day`, `five_hour`, `model_scoped` such as Fable, and spend budgets, with OAuth `/api/oauth/usage` fallback). Expired/signed-out accounts expose a `Sign in` / `Renew sign-in` terminal launcher.
3. **Antigravity** (`dictator`) — T3 `retrieveUserQuotaSummary` / `fetchAvailableModels` against `daily-cloudcode-pa.googleapis.com` and `cloudcode-pa.googleapis.com` using the local OAuth token (`acp_token.json`, `antigravity-oauth-token`, or macOS keyring `gemini`/`antigravity`).
4. **Grok** (`dictator`) — T3 billing API `GET https://cli-chat-proxy.grok.com/v1/billing?format=credits` using `~/.grok/auth.json`.
5. **Kimi Code** (`dictator`) — `GET https://api.kimi.com/coding/v1/usages` using `~/.kimi-code/credentials/kimi-code.json` (with `KIMI_API_KEY` / `~/.kimix/token` / `config.toml` fallbacks).
6. **Claude (GLM)** (`dictator`) — Z.ai GLM Coding Plan `GET https://api.z.ai/api/monitor/usage/quota/limit` using `~/.claude-glm/settings.json` (`apiKeyHelper`) or `ZAI_CODING_PLAN_API_KEY`.
7. **Muse Code** (`dictator`) — `muse serve --disable-shell --disable-write --no-session-log` MSP `usage/refresh` (`experimentalApi: true`) + `account/read`, reporting active subscription windows or truthful `"No active subscription"`.

Every card headlines its primary weekly (or monthly) quota as **percent
remaining** (`N% left`), with scarcity colors (green plenty, amber/red little).
Raw `used` values stay untouched in `Monitor.state` for MCP consumers.
Credentials are read locally and never logged, printed, or sent to the renderer.

## Controls

- Layout switch (top right: `1a` radial / `1b` bars / `1c` numerals / `AI` accounts / `SET` settings) persists via IPC settings and survives restart.
- **Auto-flip**: alternates between your chosen performance screen (`1a`, `1b`, or `1c`) and the `AI` accounts screen every **5 seconds** by default, pausing automatically whenever the pointer hovers over the screen or while on the Settings screen. Configure the interval (or disable it) from the `SET` screen.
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
```
