'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { request, connection, decodeConnection } = require('./dashboard-client.cjs');
const { browseServers, endpoint, endpointKey, endpointUrl } = require('./dashboard-discovery.cjs');
const { saveSettings } = require('./settings.cjs');

const LOCAL = 'local';
const DISCOVERY_MS = 2000;

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
}

class DesktopDashboard {
  constructor({ userData, safeStorage, onUpdate, executable, script, browse = browseServers }) {
    this.userData = userData;
    this.onUpdate = onUpdate;
    this.executable = executable;
    this.script = script;
    this.browse = browse;
    this.services = [];
    this.file = path.join(userData, 'dashboard-server.json');
    this.server = readJson(this.file);
    this.server = this.server?.key === LOCAL ? { key: LOCAL } : endpoint(this.server);
    if (!this.server) {
      // Migrate an existing numeric server without retaining its bearer in the new preference.
      try {
        const old = decodeConnection(safeStorage.decryptString(fs.readFileSync(path.join(userData, 'dashboard-client'))));
        const url = new URL(old.url);
        this.server = endpoint({ name: 'Saved SysMon server', id: old.pin, pin: old.pin, ip: url.hostname, port: Number(url.port) || 443 });
      } catch {}
    }
    this.state = { machines: [], accounts: [], updatedAt: null };
    this.sequence = 0;
    this.lastStart = 0;
  }

  descriptor() { return readJson(path.join(this.userData, 'dashboard-connection.json')); }
  key() { return this.server && (this.server.key === LOCAL ? LOCAL : endpointKey(this.server)); }
  catalog() {
    const local = this.descriptor();
    const available = new Map(this.services.map(service => [endpointKey(service), service]));
    const advertised = endpoint(local?.shared);
    if (advertised) available.set(endpointKey(advertised), advertised);
    else if (local?.local) available.set(LOCAL, { name: 'This computer', url: local.local.url });
    return available;
  }
  selected() {
    const local = this.descriptor();
    if (this.key() === LOCAL) return local?.local;
    if (!this.server) return null;
    if (local?.shared && endpointKey(local.shared) === this.key()) return local.local;
    return connection({ url: endpointUrl(this.server), pin: this.server.pin });
  }
  mcpEndpoint() { return this.selected()?.token ? this.descriptor()?.mcp : null; }

  info() {
    const selected = this.key();
    const services = [...this.catalog()].map(([key, server]) => ({
      key, name: server.name, url: server.url || endpointUrl(server), discovered: true,
    }));
    if (selected && !services.some(service => service.key === selected)) {
      services.push({ key: selected, name: this.server.name || 'This computer', url: this.selected()?.url, discovered: false });
    }
    return { services, selected, connected: !this.state.connectionError && !!this.state.updatedAt, searching: !this.discoveryReady };
  }

  save(server) {
    saveSettings(this.file, server);
    this.server = server;
    this.sequence++;
  }
  async configure(key) {
    const server = this.catalog().get(key);
    if (!server) throw new Error('This SysMon server is no longer advertised');
    this.save(key === LOCAL ? { key: LOCAL } : server);
    this.state = { machines: [], accounts: [], updatedAt: null };
    await this.poll();
    return this.info();
  }

  choose() {
    if (!this.discoveryReady) return;
    const servers = this.catalog();
    const current = this.server;
    let candidate;
    if (current && this.key() !== LOCAL) {
      candidate = servers.get(this.key());
      if (!candidate && current.id === current.pin) {
        candidate = this.services.find(s => s.pin === current.pin && s.ip === current.ip && s.port === current.port);
      }
    } else if (!current && servers.size === 1) {
      const [key, service] = servers.entries().next().value;
      candidate = key === LOCAL ? { key: LOCAL } : service;
    }
    if (!candidate || JSON.stringify(candidate) === JSON.stringify(current)) return;
    this.save(candidate);
    if (!current || current.ip !== candidate.ip || current.port !== candidate.port) {
      this.state = { machines: [], accounts: [], updatedAt: null };
    }
  }

  startFallback() {
    if (Date.now() - this.lastStart < 20000) return;
    this.lastStart = Date.now();
    const child = spawn(this.executable, [this.script], {
      detached: true, windowsHide: true, stdio: 'ignore',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', SYSMON_USERDATA: this.userData },
    });
    child.on('error', () => {});
    child.unref();
  }

  async poll() {
    try { this.choose(); } catch {}
    const sequence = this.sequence;
    const config = this.selected();
    try {
      if (!config) {
        if (this.discoveryReady && (!this.server && !this.catalog().size || this.key() === LOCAL)) this.startFallback();
        this.state.connectionError = this.catalog().size > 1 ? 'Choose a server in Settings' : 'Looking for SysMon servers';
      } else {
        const state = await request(config, 'snapshot');
        if (sequence !== this.sequence) return;
        this.state = state;
      }
    } catch (error) {
      if (sequence !== this.sequence) return;
      if (this.key() === LOCAL && error.code === 'ECONNREFUSED') this.startFallback();
      const stale = row => row.status === 'live' ? { ...row, status: 'stale' } : row;
      this.state = {
        ...this.state, connectionError: 'SysMon server unavailable',
        machines: this.state.machines.map(stale), accounts: this.state.accounts.map(stale),
      };
    }
    this.onUpdate(this.state);
  }
  start() {
    this.stopBrowsing = this.browse(services => { this.services = services; this.onUpdate(this.state); });
    this.discoveryTimer = setTimeout(() => { this.discoveryReady = true; }, DISCOVERY_MS);
    const poll = async () => {
      await this.poll();
      if (!this.stopped) this.timer = setTimeout(poll, 2500);
    };
    poll();
  }
  stop() {
    this.stopped = true;
    this.sequence++;
    clearTimeout(this.timer);
    clearTimeout(this.discoveryTimer);
    this.stopBrowsing?.();
  }
  request(route, change) {
    const config = this.selected();
    if (!config) throw new Error('Choose a SysMon server');
    return request(config, route, change);
  }
}

module.exports = { DesktopDashboard };
