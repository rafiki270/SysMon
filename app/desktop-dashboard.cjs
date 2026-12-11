'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { request, connection, DEFAULT_URL, encodeConnection, decodeConnection } = require('./dashboard-client.cjs');

function descriptor(userData) {
  try { return JSON.parse(fs.readFileSync(path.join(userData, 'dashboard-connection.json'), 'utf8')); }
  catch { return null; }
}
function readRemote(userData, safeStorage) {
  try { return decodeConnection(safeStorage.decryptString(fs.readFileSync(path.join(userData, 'dashboard-client')))); }
  catch { return null; }
}

class DesktopDashboard {
  constructor({ userData, safeStorage, onUpdate, executable, script }) {
    this.userData = userData;
    this.safeStorage = safeStorage;
    this.onUpdate = onUpdate;
    this.executable = executable;
    this.script = script;
    this.remote = readRemote(userData, safeStorage);
    this.state = { machines: [], accounts: [], updatedAt: null };
    this.sequence = 0;
    this.lastStart = 0;
  }

  selected() {
    return this.remote || descriptor(this.userData)?.local || connection({ url: DEFAULT_URL });
  }
  mcpEndpoint() { return this.remote ? null : descriptor(this.userData)?.mcp; }
  info() {
    return {
      url: this.selected().url, remote: !!this.remote, connected: !this.state.connectionError && !!this.state.updatedAt,
      shareable: !!descriptor(this.userData)?.shared && !this.remote,
    };
  }
  share() {
    const config = !this.remote && descriptor(this.userData)?.shared;
    if (!config) throw new Error('The local service has no LAN connection code');
    return encodeConnection(config);
  }
  async configure(action) {
    const saved = path.join(this.userData, 'dashboard-client');
    if (action === 'local') {
      fs.rmSync(saved, { force: true });
      this.remote = null;
    } else {
      const config = decodeConnection(action);
      await request(config, 'snapshot');
      if (!this.safeStorage.isEncryptionAvailable() || this.safeStorage.getSelectedStorageBackend?.() === 'basic_text') {
        throw new Error('The system credential store is unavailable');
      }
      fs.writeFileSync(saved + '.tmp', this.safeStorage.encryptString(encodeConnection(config)), { mode: 0o600 });
      fs.renameSync(saved + '.tmp', saved);
      this.remote = config;
    }
    this.sequence++;
    this.state = { machines: [], accounts: [], updatedAt: null };
    await this.poll();
    return this.info();
  }
  startFallback() {
    if (this.remote || Date.now() - this.lastStart < 20000) return;
    this.lastStart = Date.now();
    const child = spawn(this.executable, [this.script], {
      detached: true, windowsHide: true, stdio: 'ignore',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', SYSMON_USERDATA: this.userData },
    });
    child.on('error', () => {});
    child.unref();
  }
  async poll() {
    const sequence = this.sequence;
    try {
      const state = await request(this.selected(), 'snapshot');
      if (sequence !== this.sequence) return;
      this.state = state;
    } catch (error) {
      if (sequence !== this.sequence) return;
      if (error.code === 'ECONNREFUSED') this.startFallback();
      const stale = row => row.status === 'live' ? { ...row, status: 'stale' } : row;
      this.state = {
        ...this.state, connectionError: 'SysMon server unavailable',
        machines: this.state.machines.map(stale), accounts: this.state.accounts.map(stale),
      };
    }
    this.onUpdate(this.state);
  }
  start() {
    const poll = async () => {
      await this.poll();
      if (!this.stopped) this.timer = setTimeout(poll, 2500);
    };
    poll();
  }
  stop() { this.stopped = true; this.sequence++; clearTimeout(this.timer); }
  request(route, change) { return request(this.selected(), route, change); }
}

module.exports = { DesktopDashboard };
