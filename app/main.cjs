'use strict';
// `--mcp-stdio`: run the read-only MCP stdio adapter instead of the GUI (how
// installed MCP clients reach the app's stats; see docs/MCP.md). Dispatched
// before electron, the single-instance lock, windows, and provider pollers:
// the adapter never launches a second GUI, never touches the lock, and exits
// when the client's stdio closes.
if (process.argv.includes('--mcp-stdio')) {
  require('./mcp/stdio.cjs').main().catch((e) => {
    console.error(`SysMon MCP stdio adapter failed: ${e.message}`);
    process.exit(1);
  });
  return;
}
const { app, BrowserWindow, ipcMain, screen, Menu, Tray, nativeImage, clipboard, powerMonitor, safeStorage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { Monitor, hosts, detectLocalId } = require('./monitor.cjs');
const { DesktopDashboard } = require('./desktop-dashboard.cjs');
const { createClaudeAuth } = require('./auth.cjs');
const { loadSettings, saveSettings, layouts, machineLayouts, normalizeFlipSeconds, normalizeMachineOrder, resolvePlacement, fitWindowBounds } = require('./settings.cjs');

let win, tray, monitor, dashboard, settings, file, claudeAuth, quitting = false, mcpHandle = null;
const claudeRefreshTimers = new Set();
// Test mode (SYSMON_TEST=1): no real polling, no login items, isolated userData,
// deterministic fixture states from SYSMON_FIXTURE. Used by Playwright flows.
const TEST = process.env.SYSMON_TEST === '1';
let displayStub = null; // test-only override for hotplug simulation

// Test userData must be set before the single-instance lock: the lock lives in
// userData, so tests could otherwise collide with an installed app instance.
if (process.env.SYSMON_USERDATA) app.setPath('userData', process.env.SYSMON_USERDATA);
if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => { win?.show(); win?.focus(); });

function allDisplays() { return displayStub || screen.getAllDisplays(); }
function primaryId() { try { return screen.getPrimaryDisplay().id; } catch { return null; } }

let placeTimer = null, placement = null, placementSig = null;
function placeWindow() {
  if (!win || win.isDestroyed()) return;
  const displays = allDisplays();
  const decision = resolvePlacement(displays, displays.length ? primaryId() : null, settings.displayId);
  if (decision.remember) { settings.displayId = decision.display.id; saveSettings(file, settings); }
  const fullscreen = decision.mode === 'fullscreen';
  const cur = win.isFullScreen() ? win.getNormalBounds() : win.getBounds();
  const area = decision.display ? decision.display.workArea || decision.display.bounds : null;
  const bounds = area ? (fullscreen ? decision.display.bounds : fitWindowBounds(area, cur.width, cur.height)) : null;
  placement = { mode: decision.mode, displayId: decision.display ? decision.display.id : null, bounds };
  const sig = `${decision.mode}:${placement.displayId}:${bounds ? `${bounds.x},${bounds.y},${bounds.width},${bounds.height}` : ''}`;
  if (sig === placementSig && win.isFullScreen() === fullscreen) return;
  placementSig = sig;
  try {
    if (win.isFullScreen()) win.setFullScreen(false);
    if (bounds) win.setBounds(bounds);
    if (fullscreen) win.setFullScreen(true);
  } catch (e) { console.log(`[sysmon] window placement failed: ${e.message}`); }
}
function schedulePlaceWindow(ms = 150) {
  clearTimeout(placeTimer);
  placeTimer = setTimeout(() => { placeTimer = null; placeWindow(); }, ms);
}
function trusted(event) { return win && event.sender === win.webContents && event.senderFrame?.url === win.webContents.getURL(); }
function handle(name, fn) { ipcMain.handle(name, (event, ...args) => { if (!trusted(event)) throw new Error('Untrusted sender'); return fn(...args); }); }

const xdgAutostart = () => path.join(app.getPath('home'), '.config', 'autostart', 'sysmon.desktop');
function loginItemState() {
  if (process.platform === 'linux') { try { return fs.existsSync(xdgAutostart()); } catch { return false; } }
  return app.getLoginItemSettings().openAtLogin;
}
function setLoginItem(enabled) {
  if (process.platform === 'linux') {
    const p = xdgAutostart();
    try {
      if (!enabled) { fs.rmSync(p, { force: true }); return; }
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const exe = (process.env.APPIMAGE || process.execPath).replaceAll('"', '\\"');
      fs.writeFileSync(p, `[Desktop Entry]\nType=Application\nName=SysMon\nExec="${exe}"\nX-GNOME-Autostart-enabled=true\n`, { mode: 0o644 });
    } catch {}
    return;
  }
  app.setLoginItemSettings({ openAtLogin: enabled });
}

function applyFixture(fixtureFile) {
  const fixture = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));
  const merge = (patch) => {
    if (patch.machines) for (const pm of patch.machines) {
      const m = monitor.state.machines.find(x => x.id === pm.id);
      if (m) Object.assign(m, pm);
    }
    if (patch.accounts) for (const pa of patch.accounts) {
      const a = monitor.state.accounts.find(x => x.id === pa.id);
      if (a) Object.assign(a, pa);
    }
    if (Array.isArray(patch.machineOrder)) monitor.state.machineOrder = normalizeMachineOrder(patch.machineOrder);
    monitor.publish();
  };
  if (fixture.initial) merge(fixture.initial);
  for (const frame of fixture.frames || []) setTimeout(() => merge(frame.patch), frame.after || 0);
}

app.whenReady().then(() => {
  file = path.join(app.getPath('userData'), 'settings.json');
  const firstRun = !fs.existsSync(file);
  settings = loadSettings(file);
  if (TEST) monitor = new Monitor();
  else dashboard = new DesktopDashboard({
    userData: app.getPath('userData'), safeStorage, executable: process.execPath,
    script: path.join(__dirname, 'server.cjs'),
    onUpdate: s => { if (win && !win.isDestroyed()) win.webContents.send('update', s); },
  });
  Menu.setApplicationMenu(null);
  win = new BrowserWindow({ show: false, frame: true, autoHideMenuBar: true, title: 'SysMon', width: TEST ? 1600 : 1280, height: TEST ? 900 : 760, backgroundColor: '#0a0d0b', webPreferences: { preload: path.join(__dirname, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape') win.setFullScreen(false);
    if (input.type === 'keyDown' && input.key === 'F11') win.setFullScreen(!win.isFullScreen());
  });
  handle('snapshot', () => dashboard?.state || monitor.state);
  handle('dashboard:info', () => dashboard?.info() || { connected: true, selected: 'local', services: [{ key: 'local', name: 'This computer' }] });
  handle('dashboard:select', key => dashboard.configure(key));
  handle('dashboard:accounts', () => dashboard ? dashboard.request('accounts') : monitor.describeAccounts());
  handle('dashboard:change', patch => dashboard ? dashboard.request('accounts', patch) : monitor.changeAccounts(patch));
  handle('dashboard:refresh', () => dashboard ? dashboard.request('refresh', {}) : true);
  handle('settings', () => settings);
  handle('layout', layout => {
    if (!layouts.includes(layout) || layout === 'settings') throw new Error('Invalid layout');
    settings.layout = layout;
    if (machineLayouts.includes(layout)) settings.machineLayout = layout;
    saveSettings(file, settings);
    return settings;
  });
  handle('settings:update', patch => {
    if (!patch || typeof patch !== 'object') throw new Error('Invalid settings patch');
    if (patch.flipSeconds !== undefined) {
      const n = Number(patch.flipSeconds);
      if (typeof patch.flipSeconds === 'boolean' || !Number.isFinite(n) || n < 0) throw new Error('Invalid flip interval');
      settings.flipSeconds = normalizeFlipSeconds(n);
    }
    if (patch.machineLayout !== undefined) {
      if (!machineLayouts.includes(patch.machineLayout)) throw new Error('Invalid machine layout');
      settings.machineLayout = patch.machineLayout;
      if (machineLayouts.includes(settings.layout)) settings.layout = patch.machineLayout;
    }
    if (patch.machineOrder !== undefined) {
      if (!Array.isArray(patch.machineOrder)) throw new Error('Invalid machine order');
      settings.machineOrder = normalizeMachineOrder(patch.machineOrder);
    }
    saveSettings(file, settings);
    return settings;
  });
  handle('displays', () => { const ds = allDisplays(); const pid = ds.length ? primaryId() : null; return ds.map(d => ({ id: d.id, bounds: d.bounds, primary: d.id === pid })); });
  handle('display', id => { if (!allDisplays().some(d => d.id === id)) throw new Error('Unknown display'); settings.displayId = id; saveSettings(file, settings); placeWindow(); win.show(); return settings; });

  // Claude sign-in: narrow allowlist of host ids that own a Claude card.
  const claudeLoginLog = [];
  const recordSpawn = (command, args) => { claudeLoginLog.push({ command, args }); return { on(ev, cb) { if (ev === 'exit') setImmediate(() => cb(0)); return this; }, unref() {} }; };
  claudeAuth = createClaudeAuth({
    hosts: hosts.map(h => ({ id: h.id, os: h.os, ssh: h.ssh, fallback: h.fallback, local: h.id === detectLocalId() })),
    claudeHosts: TEST ? monitor.state.accounts.filter(a => a.vendor === 'Claude').map(a => a.host) : hosts.map(h => h.id),
    ...(TEST ? { spawnImpl: recordSpawn, writeFile: async (p, content) => { claudeLoginLog.push({ script: p, content }); } } : {}),
    onLaunched: TEST ? null : hostId => {
      for (const ms of [20000, 60000, 120000]) {
        const t = setTimeout(() => { claudeRefreshTimers.delete(t); if (dashboard) dashboard.request('refresh', {}).catch(() => {}); }, ms);
        claudeRefreshTimers.add(t);
      }
    },
  });
  handle('connect-claude', hostId => {
    if (dashboard && !dashboard.state.accounts.some(a => a.host === hostId && a.vendor === 'Claude' && !a.id.startsWith('t3-'))) {
      throw new Error('This account is managed by T3 Code');
    }
    return claudeAuth.connect(hostId);
  });
  if (TEST) {
    handle('test:displays', (list, opts) => { displayStub = list; if (opts?.reset) { settings.displayId = null; saveSettings(file, settings); } placeWindow(); return allDisplays().map(d => d.id); });
    handle('test:real-displays', () => { displayStub = null; placeWindow(); return true; });
    handle('test:placement', () => placement);
    handle('test:claude-logins', () => claudeLoginLog);
  }
  monitor?.on('update', s => { if (!win.isDestroyed()) win.webContents.send('update', s); });
  win.loadFile(path.join(__dirname, 'renderer/index.html'));
  win.once('ready-to-show', () => { placeWindow(); win.show(); });
  const fallbackIcon = nativeImage.createFromDataURL('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAABGElEQVQ4T6WTwQ3CMAxF/0xgB8AAmIAJMAEmYAImwARsgAkwAROwAWwAjEAH4BkHJIpDUuoBkSxn8X/fjgPgKwkIJD3Pd0KIIZM9SZA0A3CH+AEoqQNwBTDT3CSAfYG6qXMF1fmsPF8awDnASERpwJsCGNUteDWAsgATGaBLsjZWGPHMpPWg6X+CJAFo64Qlaz2lrZ+A/PpTk+ZqXAHcAGxuIOOu1SVPvsm89MPMmqMwAHZwnwNUbi99/f4HsCtOgdKaBFRmi0EjXDkUPSpByQuBQCVJeBxIGcqhAGVpMoMssoB8KTIJPBGEDqwLD+nDTngXofIdcaDpSCNsZKUCRmvauvcBV4KNhgUdCI93EF+/IPTVHX3+8WcNVa6XD/WG0evAKI1LGNRDgvBAAAAAElFTkSuQmCC');
  const icon = nativeImage.createFromPath(path.join(__dirname, 'renderer', 'icons', 'sysmon.png'));
  tray = new Tray(icon.isEmpty() ? fallbackIcon : icon.resize({ width: 20, height: 20 }));
  tray.setToolTip('SysMon');
  const mcpEndpoint = () => mcpHandle?.endpoint() || (dashboard?.info().connected ? dashboard.mcpEndpoint() : null);
  const menu = () => Menu.buildFromTemplate([
    { label: 'Show on second display', click: () => { settings.displayId = null; saveSettings(file, settings); placeWindow(); win.show(); } },
    { label: 'Displays', submenu: allDisplays().map((d, i) => ({ label: `Display ${i + 1} · ${d.size.width} × ${d.size.height}`, type: 'radio', checked: d.id === settings.displayId, click: () => { settings.displayId = d.id; saveSettings(file, settings); placeWindow(); win.show(); } })) },
    { label: `MCP: ${mcpEndpoint() || 'unavailable'}`, enabled: false },
    { label: 'Copy MCP endpoint', enabled: !!mcpEndpoint(), click: () => clipboard.writeText(mcpEndpoint()) },
    { label: 'Start at login', type: 'checkbox', checked: loginItemState(), click: item => setLoginItem(item.checked) },
    { type: 'separator' },
    { label: 'Quit SysMon', click: () => { quitting = true; app.quit(); } },
  ]);
  tray.on('click', () => win.show());
  tray.on('right-click', () => tray.popUpContextMenu(menu()));
  win.on('close', e => { if (!quitting) { e.preventDefault(); win.hide(); } });
  screen.on('display-added', () => schedulePlaceWindow());
  screen.on('display-removed', () => schedulePlaceWindow());
  screen.on('display-metrics-changed', () => schedulePlaceWindow());
  powerMonitor.on('resume', () => { schedulePlaceWindow(); setTimeout(() => { if (!quitting) placeWindow(); }, 2000); });
  if (!TEST) {
    if (app.isPackaged && firstRun && !loginItemState()) setLoginItem(true);
    dashboard.start();
  } else if (process.env.SYSMON_FIXTURE) {
    applyFixture(process.env.SYSMON_FIXTURE);
  }
  if (TEST && process.env.SYSMON_MCP === '1') {
    require('./mcp/index.cjs').start({
      monitor,
      userData: app.getPath('userData'),
      log: msg => console.log(`[sysmon] ${msg}`),
      port: Number(process.env.SYSMON_MCP_PORT) || (TEST ? 0 : 7738),
      mdns: !TEST,
    }).then(h => { mcpHandle = h; }).catch(e => console.log(`[sysmon] MCP failed to start: ${e.message}`));
  }
});
app.on('before-quit', () => { quitting = true; monitor?.stop(); dashboard?.stop(); clearTimeout(placeTimer); for (const t of claudeRefreshTimers) clearTimeout(t); claudeRefreshTimers.clear(); mcpHandle?.stop(); });
app.on('window-all-closed', () => {});
