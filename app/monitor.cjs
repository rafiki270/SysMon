// Aggregates machine telemetry (daemon-over-SSH-tunnel, local collector) and
// AI account rate-limit readings (T3-matching local / SSH stdin collectors)
// into one published state. Never fabricates values: failed reads preserve the
// last valid reading and mark it stale; hosts never reached stay offline.
'use strict';
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const EventEmitter = require('node:events');
const collector = require('./collector.cjs');
const { HostLink } = require('./link.cjs');
const { AccountConfig, legacyAccounts } = require('./accounts.cjs');

const hosts = [
  { id: 'minis', name: 'Minis', os: 'WINDOWS', address: '192.168.1.165', ssh: 'ondre@Minis.local', fallback: 'ondre@192.168.1.165', localPort: 17378 },
  { id: 'dictator', name: 'dictator', os: 'MAC', address: '192.168.1.229', ssh: 'dictator@dictator.local', fallback: 'dictator@192.168.1.229', localPort: 17379 },
  { id: 'umac', name: 'umac', os: 'LINUX', distro: 'ubuntu', address: '192.168.1.192', ssh: 'umac@umac.local', fallback: 'umac@192.168.1.192', localPort: 17380 },
  { id: 'maxis', name: 'Maxis', os: 'WINDOWS', address: '192.168.1.90', ssh: 'ondre@Maxis.local', fallback: 'ondre@192.168.1.90', localPort: 17381 },
  { id: 'liberator', name: 'Liberator', os: 'MAC', address: '192.168.1.182', ssh: 'pro@liberator.local', fallback: 'pro@192.168.1.182', localPort: 17383 },
  { id: 'rog', name: 'ROG Ally', os: 'WINDOWS', address: 'rog.lan', ssh: 'ondre@rog.lan', fallback: 'ondre@192.168.1.226', localPort: 17384 },
  { id: 'build1', name: 'build1', os: 'LINUX', distro: 'ubuntu', address: 'build1.unlikeotherai.com', ssh: 'root@build1.unlikeotherai.com', fallback: 'root@195.242.153.21', localPort: 17385 },
  { id: 'staging', name: 'Staging', os: 'LINUX', distro: 'ubuntu', address: 'unlikeotherai.com', ssh: 'nessie-hetzner', fallback: 'root@178.105.82.46', localPort: 17382 },
  { id: 'server1', name: 'server1', os: 'LINUX', distro: 'ubuntu', address: '192.168.1.230', ssh: 'server@server1.local', fallback: 'server@192.168.1.230', localPort: 17386, machineReader: 'systemPython' },
  { id: 'server2', name: 'server2', os: 'LINUX', distro: 'ubuntu', address: '192.168.1.116', ssh: 'server@server2.local', fallback: 'server@192.168.1.116', localPort: 17387, machineReader: 'systemPython' },
];

const HOST_ACCOUNTS = legacyAccounts;
const ACCOUNT_HOSTS = Object.keys(HOST_ACCOUNTS);
const STALE_AFTER_MS = 12000;
const source = fs.readFileSync(path.join(__dirname, 'collector.cjs'), 'utf8');
const systemPythonSource = fs.readFileSync(path.join(__dirname, 'linux-telemetry.py'), 'utf8');

// Decide which host is local by hostname first, then by platform.
function detectLocalId({ platform = os.platform(), hostname = os.hostname() } = {}) {
  const hn = String(hostname).toLowerCase().replace(/\.(local|lan)$/, '');
  const byName = hosts.find(h => h.id === hn || h.name.toLowerCase() === hn || (h.id === 'build1' && hn === 'build-1'));
  if (byName) return byName.id;
  return { win32: 'minis', darwin: 'dictator', linux: 'umac' }[platform] || null;
}

// Remote shells differ: the Windows PCs run PowerShell (system Node is on PATH), while
// macOS/Linux need the user's local Node prepended to PATH first.
function remoteCommand(host, mode) {
  if (mode === 'machine' && host.machineReader === 'systemPython') return '/usr/bin/python3 -';
  if (host.os === 'WINDOWS') return `node - ${mode}`;
  return "export PATH=\"$HOME/.local/node/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\"; node - " + mode;
}

function sshCollect(host, mode, target = host.ssh) {
  const usesPython = mode === 'machine' && host.machineReader === 'systemPython';
  return new Promise((resolve, reject) => {
    // Source is sent over encrypted stdin. No remote installation or credentials copy.
    // IPv4 only: stale IPv6 mDNS records cost a ConnectTimeout each before the real address.
    const p = spawn('ssh', ['-4', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2', '-o', 'StrictHostKeyChecking=accept-new', target, remoteCommand(host, mode)], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', done = false;
    const timer = setTimeout(() => finish(new Error('timeout')), 45000);
    function finish(e, v) { if (done) return; done = true; clearTimeout(timer); p.kill(); e ? reject(e) : resolve(v); }
    p.on('error', e => finish(e));
    p.stdin.on('error', () => {});
    p.stderr.resume();
    p.stdout.on('data', d => { output += d.toString(); if (output.length > 2e6) finish(new Error('oversized')); });
    p.on('close', code => {
      if (code !== 0) return finish(new Error('offline'));
      try {
        const reading = JSON.parse(output.trim());
        if (!usesPython) return finish(null, reading);
        const { nvidia, ...metrics } = reading;
        finish(null, { ...metrics, ...collector.parseNvidia(nvidia) });
      } catch { finish(new Error('invalid collector response')); }
    });
    // node-stdin sets require.main!==module, so invoke the runner explicitly.
    p.stdin.end(usesPython ? systemPythonSource : source + '\n;module.exports.run(' + JSON.stringify(mode) + ').then(x=>process.stdout.write(JSON.stringify(x)+"\\n")).catch(()=>{process.stdout.write(JSON.stringify({status:"unavailable"})+"\\n");process.exitCode=1;});');
  }).catch(e => { if (target === host.ssh && host.fallback) return sshCollect(host, mode, host.fallback); throw e; });
}

function daemonAccounts(host, vendors, timeoutMs = 35000) {
  return new Promise((resolve, reject) => {
    const qs = vendors && vendors.length ? `?vendors=${encodeURIComponent(vendors.join(','))}` : '';
    const req = http.get({ host: '127.0.0.1', port: host.localPort, path: `/accounts${qs}`, timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (chunk) => {
        body += chunk;
        if (body.length > 2e6) { req.destroy(); reject(new Error('oversized')); }
      });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`http ${res.statusCode}`));
        try {
          const data = JSON.parse(body);
          if (!Array.isArray(data)) return reject(new Error('invalid daemon accounts response'));
          resolve(data);
        } catch {
          reject(new Error('invalid daemon accounts json'));
        }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
  });
}

function reconcileAccount(old, reading) {
  const sampledAt = reading.sampledAt || old?.sampledAt || null;
  if (reading.status === 'live') return { ...reading, sampledAt, lastSuccessAt: sampledAt };
  const keepWindows = old?.windows?.length && (!reading.identity || reading.identity === old.identity);
  return {
    ...reading, sampledAt,
    lastSuccessAt: keepWindows ? old.lastSuccessAt : null,
    identity: reading.identity || (keepWindows ? old.identity : undefined),
    windows: keepWindows ? old.windows : reading.windows || [],
    status: keepWindows && reading.status !== 'auth' ? 'stale' : reading.status,
  };
}

function groupKimiAccounts(accounts, links) {
  const identitiesByHost = new Map();
  const groups = new Map();
  const rows = [];
  for (const { identity, ...row } of accounts) {
    if (row.vendor !== 'Kimi' || !identity) continue;
    if (!identitiesByHost.has(row.host)) identitiesByHost.set(row.host, new Set());
    identitiesByHost.get(row.host).add(identity);
  }
  for (const { identity, ...row } of accounts) {
    if (row.vendor !== 'Kimi') {
      rows.push({ row });
      continue;
    }
    // Only allow an explicitly linked source to join a profile verified on its own host.
    const local = identitiesByHost.get(row.host) || [];
    const key = identity || [...local].find(id => links.get(id)?.sources.includes(row.id));
    if (!key) {
      rows.push({ row });
      continue;
    }
    let group = groups.get(key);
    if (!group) {
      group = { row, hosts: new Set([row.host]) };
      groups.set(key, group);
      rows.push(group);
    }
    group.hosts.add(row.host);
    for (const host of links.get(key)?.hosts ?? []) {
      const observed = identitiesByHost.get(host);
      if (!observed || observed.has(key)) group.hosts.add(host);
    }
    const current = group.row;
    if (
      row.windows.length &&
      (!current.windows.length ||
        (row.status === current.status && (row.sampledAt ?? 0) > (current.sampledAt ?? 0)) ||
        (row.status === 'live' && current.status !== 'live'))
    ) group.row = { ...row, id: current.id, label: current.label, host: current.host };
  }
  return rows.map(({ row, hosts }) => hosts?.size > 1 ? { ...row, hosts: [...hosts] } : row);
}

class Monitor extends EventEmitter {
  constructor({ log = () => {}, inject, readAccounts, daemonAccounts: readDaemonAccounts, sshCollect: readSshCollect, accountConfig, t3 } = {}) {
    super();
    this.log = log;
    this.inject = inject; // test hook: {machines, accounts} applied in start()
    this.readAccounts = readAccounts || null; // test hook: replaces local/ssh reads
    this._daemonAccounts = readDaemonAccounts || daemonAccounts;
    this._sshCollect = readSshCollect || sshCollect;
    this.localId = detectLocalId();
    this.accountConfig = accountConfig || new AccountConfig(null, hosts);
    this.t3 = t3;
    this.imported = [];
    this.t3Status = t3 ? 'connecting' : 'disabled';
    this.t3Timer = null;
    this.t3Read = null;
    this.manualRows = new Map();
    this.groups = new Map();
    this.state = {
      machines: hosts.map(h => ({ ...h, local: h.id === this.localId, status: 'connecting', sampledAt: null, history: [] })),
      accounts: [],
      machineOrder: [...this.config.machineOrder],
      updatedAt: null,
    };
    this.stopped = false;
    this.timers = new Set();
    this.accountNext = {};
    this.accountTimers = new Map(); // host.id -> the single pending chain wake-up
    this.accountBusy = new Set(); // host.id with a read in flight
    this.links = [];
    this.hostLinks = new Map();
    this.applyAccountConfig();
  }
  get config() { return this.accountConfig.config; }
  describeAccounts() {
    return { ...this.accountConfig.describe(this.imported), t3Status: this.t3Status };
  }
  changeAccounts(change) {
    this.accountConfig.update(change, this.imported);
    this.applyAccountConfig();
    if (change.action === 'service' && this.config.collecting && this.config.t3Enabled) this.scheduleT3(0);
    this.publish();
    return this.describeAccounts();
  }
  applyAccountConfig() {
    this.state.machineOrder = [...this.config.machineOrder];
    const before = this.groups;
    this.groups = new Map();
    const next = new Map();
    for (const a of this.config.manual) {
      if (!a.enabled) continue;
      next.set(a.id, { ...(this.manualRows.get(a.id) || { status: 'connecting', windows: [] }), ...a, label: a.label });
      if (!this.groups.has(a.host)) this.groups.set(a.host, []);
      this.groups.get(a.host).push(a.vendor);
    }
    this.manualRows = next;
    if (!this.config.t3Enabled || !this.config.collecting) {
      this.t3Read?.abort();
      if (this.t3Timer) {
        clearTimeout(this.t3Timer);
        this.timers.delete(this.t3Timer);
        this.t3Timer = null;
      }
    }
    this.rebuildAccounts();
    if (!this.started) return;
    for (const host of hosts) {
      if (!this.config.collecting || !this.groups.has(host.id)) {
        const timer = this.accountTimers.get(host.id);
        if (timer) {
          clearTimeout(timer);
          this.timers.delete(timer);
          this.accountTimers.delete(host.id);
        }
      } else if (!this.accountTimers.has(host.id) || String(before.get(host.id)) !== String(this.groups.get(host.id))) {
        this.refreshAccounts(host.id);
      }
    }
  }
  rebuildAccounts() {
    const manual = new Map(this.manualRows);
    const imported = [];
    if (this.config.t3Enabled) {
      for (const row of this.imported) {
        const override = this.config.overrides[row.id];
        const isDefault = row.id === ({ Codex: 't3-codex', Claude: 't3-claudeAgent', GLM: 't3-claude-glm', Antigravity: 't3-antigravity', Grok: 't3-grok', Kimi: 't3-kimi-code', Muse: 't3-muse' })[row.vendor];
        const legacyId = row.host + '-' + row.vendor;
        const fallback = isDefault ? manual.get(legacyId) : null;
        if (fallback) manual.delete(legacyId);
        if (override?.enabled === false) continue;
        const useFallback = fallback?.windows.length && !row.windows.length;
        imported.push({
          ...(useFallback ? { ...row, ...fallback, id: row.id, source: 'Host probe', label: row.label } : row),
          label: override?.label || row.label,
        });
      }
    }
    this.state.accounts = groupKimiAccounts([...imported, ...manual.values()], this.accountConfig.kimiLinks).map(a =>
      !this.config.collecting && a.status === 'live' ? { ...a, status: 'stale' } : a);
  }
  scheduleT3(delay = 30000) {
    if (this.stopped || !this.started || !this.t3 || !this.config.collecting || !this.config.t3Enabled || this.t3Timer || this.t3Read) return;
    this.t3Timer = this.later(() => { this.t3Timer = null; this.pollT3(); }, delay);
  }
  async pollT3() {
    const read = this.t3Read = new AbortController();
    try {
      const result = await this.t3.read(read.signal);
      if (this.stopped || read.signal.aborted) return;
      this.imported = result.accounts.map(row => {
        const old = this.imported.find(a => a.id === row.id);
        return reconcileAccount(old, row);
      });
      if (result.usage) this.state.usage = result.usage;
      else if (!this.state.usage) this.state.usage = { status: 'unavailable', models: [] };
      this.t3Status = 'live';
    } catch {
      if (this.stopped || read.signal.aborted) return;
      this.t3Status = 'unavailable';
      this.imported = this.imported.map(row => ({ ...row, status: row.windows.length ? 'stale' : 'unavailable', message: 'T3 Code is unavailable' }));
      if (this.state.usage) this.state.usage = { ...this.state.usage, status: 'stale' };
    } finally {
      this.t3Read = null;
      if (!this.stopped) {
        this.rebuildAccounts();
        this.publish();
        this.scheduleT3();
      }
    }
  }
  refresh() {
    if (!this.config.collecting) return;
    for (const hostId of this.groups.keys()) this.refreshAccounts(hostId);
    if (this.t3) this.t3.nextSummary = 0;
    if (this.t3Timer) {
      clearTimeout(this.t3Timer);
      this.timers.delete(this.t3Timer);
      this.t3Timer = null;
    }
    this.scheduleT3(0);
  }
  later(fn, ms) {
    if (this.stopped) return null;
    const t = setTimeout(() => { this.timers.delete(t); fn(); }, ms);
    this.timers.add(t);
    return t;
  }
  publish() { this.state.updatedAt = Date.now(); this.emit('update', this.state); }
  machine(id) { return this.state.machines.find(m => m.id === id); }
  applyMetrics(host, reading) {
    const m = this.machine(host.id);
    const { type, source: via, history, ...fields } = reading;
    Object.assign(m, fields, { status: 'live', source: via, lastSuccessAt: fields.sampledAt || Date.now() });
    if (Array.isArray(history) && history.length) m.history = history.filter(x => x && Number.isFinite(x.cpu));
    else if (Number.isFinite(m.cpu)) m.history = [...m.history.filter(x => x.at > Date.now() - 60000), { at: m.sampledAt, cpu: m.cpu, gpu: Number.isFinite(m.gpu) ? m.gpu : null }];
    this.publish();
  }
  degrade(host, status) {
    const m = this.machine(host.id);
    // Preserve the last valid reading as stale; only never-reached hosts are offline.
    m.status = m.sampledAt ? 'stale' : (status === 'connecting' ? 'connecting' : 'offline');
    this.publish();
  }
  async localMachine(host) {
    if (this.stopped) return;
    try { const r = await collector.machine(); this.applyMetrics(host, { ...r, source: 'local' }); }
    catch { this.degrade(host, 'offline'); }
    this.later(() => this.localMachine(host), 2500);
  }
  startHost(host) {
    if (host.id === this.localId) { this.localMachine(host); return; }
    const link = new HostLink(host, { localPort: host.localPort, sshCollect: this._sshCollect, log: this.log });
    link.on('metrics', r => this.applyMetrics(host, r));
    link.on('status', s => {
      if (s === 'live') {
        // When the loopback daemon tunnel comes up (e.g. macOS Aqua LaunchAgent with unlocked Keychain),
        // re-read that host's AI accounts over the tunnel right away instead of waiting 120s.
        if (link.mode === 'daemon' && this.groups.has(host.id)) this.refreshAccounts(host.id);
      } else {
        this.degrade(host, s);
      }
    });
    this.links.push(link);
    this.hostLinks.set(host.id, link);
    link.start();
  }
  // Exactly one pending wake-up per host: the chain self-polls every 5s and
  // re-checks the deadline, so refresh requests never add parallel chains.
  scheduleAccounts(host, ms = 5000) {
    if (this.stopped || !this.config.collecting || !this.groups.has(host.id) || this.accountTimers.has(host.id)) return;
    const t = this.later(() => { this.accountTimers.delete(host.id); this.accounts(host); }, ms);
    if (t) this.accountTimers.set(host.id, t);
  }
  async accounts(host) {
    if (this.stopped || !this.config.collecting || !this.groups.has(host.id)) return;
    if (this.accountBusy.has(host.id)) { this.scheduleAccounts(host); return; }
    if ((this.accountNext[host.id] || 0) > Date.now()) { this.scheduleAccounts(host); return; }
    this.accountBusy.add(host.id);
    this.accountNext[host.id] = -1; // read in flight
    const vendors = this.groups.get(host.id);
    try {
      let result;
      if (this.readAccounts) {
        result = await this.readAccounts(host);
      } else if (host.id === this.localId) {
        result = await collector.accounts({}, vendors);
      } else {
        const link = this.hostLinks.get(host.id);
        if (link && link.mode === 'daemon') {
          try { result = await this._daemonAccounts(host, vendors); }
          catch { result = await this._sshCollect(host, `accounts:${vendors.join(',')}`); }
        } else {
          result = await this._sshCollect(host, `accounts:${vendors.join(',')}`);
        }
      }
      for (const r of result) {
        const id = host.id + '-' + r.vendor;
        const old = this.manualRows.get(id);
        if (old && vendors.includes(r.vendor)) this.manualRows.set(id, { ...old, ...reconcileAccount(old, r) });
      }
      const retry = Math.max(0, ...result.map(r => r.retryAfter || 0));
      if (this.accountNext[host.id] !== 0) this.accountNext[host.id] = Date.now() + Math.max(120, retry) * 1000;
    } catch {
      if (this.accountNext[host.id] !== 0) this.accountNext[host.id] = Date.now() + 120000;
      for (const [id, a] of this.manualRows) {
        if (a.host === host.id) this.manualRows.set(id, { ...a, status: a.windows.length ? 'stale' : 'unavailable', message: 'Host unavailable' });
      }
    }
    this.accountBusy.delete(host.id);
    this.rebuildAccounts();
    this.publish();
    if (this.accountNext[host.id] === 0) {
      const pending = this.accountTimers.get(host.id);
      if (pending) { clearTimeout(pending); this.timers.delete(pending); this.accountTimers.delete(host.id); }
      this.scheduleAccounts(host, 0);
    } else {
      this.scheduleAccounts(host);
    }
  }
  // Re-read one host's accounts now (e.g. right after a CLI sign-in finished)
  // instead of waiting for the next scheduled poll. Resets the deadline and
  // nudges the single existing chain — never starts a parallel one.
  refreshAccounts(hostId) {
    if (this.stopped || !this.started) return;
    const host = hosts.find(h => h.id === hostId);
    if (!host || !this.config.collecting || !this.groups.has(host.id)) return;
    this.accountNext[host.id] = 0;
    const pending = this.accountTimers.get(host.id);
    if (pending) { clearTimeout(pending); this.timers.delete(pending); this.accountTimers.delete(host.id); }
    this.scheduleAccounts(host, 0);
  }
  watchdog() {
    if (this.stopped) return;
    const now = Date.now();
    for (const m of this.state.machines) {
      if (m.status === 'live' && m.sampledAt && now - m.sampledAt > STALE_AFTER_MS) { m.status = 'stale'; this.publish(); }
    }
    this.later(() => this.watchdog(), 4000);
  }
  start() {
    this.started = true;
    hosts.forEach(h => this.startHost(h));
    hosts.filter(h => this.groups.has(h.id)).forEach(h => this.accounts(h));
    this.scheduleT3(0);
    this.watchdog();
  }
  stop() {
    this.stopped = true;
    this.t3Read?.abort();
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.accountTimers.clear();
    this.links.forEach(l => l.stop());
    this.links = [];
    this.hostLinks.clear();
  }
}
module.exports = { Monitor, hosts, HOST_ACCOUNTS, ACCOUNT_HOSTS, sshCollect, daemonAccounts, reconcileAccount, detectLocalId, remoteCommand, STALE_AFTER_MS };
