'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { saveSettings } = require('./settings.cjs');

const vendors = ['Codex', 'Claude', 'Antigravity', 'Grok', 'Kimi', 'GLM', 'Muse'];
const legacyAccounts = {
  dictator: vendors,
  minis: ['Codex', 'Claude'],
};
const defaultManual = Object.entries(legacyAccounts).flatMap(([host, names]) =>
  names.map(vendor => ({ id: host + '-' + vendor, host, vendor, enabled: true })));
const defaultConfig = () => ({ manual: defaultManual.map(a => ({ ...a })), overrides: {}, t3Enabled: true, collecting: true, machineOrder: [] });
const labelFor = v => typeof v === 'string' ? v.trim().slice(0, 80) : '';

class AccountConfig {
  constructor(file, hosts) {
    this.file = file;
    this.hosts = hosts;
    this.config = defaultConfig();
    this.kimiLinks = new Map();
    if (!file) return;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(data.manual)) this.config.manual = data.manual
        .filter(a => this.validManual(a.host, a.vendor))
        .map(a => this.manual(a.host, a.vendor, a.label, a.enabled !== false));
      if (data.overrides && typeof data.overrides === 'object') {
        this.config.overrides = Object.fromEntries(Object.entries(data.overrides).filter(([id]) => id.startsWith('t3-'))
          .map(([id, a]) => [id, { label: labelFor(a?.label), enabled: a?.enabled !== false }]));
      }
      this.config.t3Enabled = data.t3Enabled !== false;
      this.config.collecting = data.collecting !== false;
      this.config.machineOrder = this.normalizeMachineOrder(data.machineOrder);
      for (const link of Array.isArray(data.kimiLinks) ? data.kimiLinks : []) {
        if (!link || typeof link.identity !== 'string' || !/^[a-f0-9]{64}$/.test(link.identity)) continue;
        this.kimiLinks.set(link.identity, {
          hosts: Array.isArray(link.hosts) ? link.hosts.filter(id => this.hosts.some(host => host.id === id)) : [],
          sources: Array.isArray(link.sources) ? link.sources.filter(id => typeof id === 'string' && id.startsWith('t3-source-')) : [],
        });
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw new Error('Could not read SysMon account configuration');
    }
  }
  validManual(host, vendor) {
    return this.hosts.some(h => h.id === host) && vendors.includes(vendor);
  }
  normalizeMachineOrder(order) {
    if (!Array.isArray(order)) return [];
    const seen = new Set();
    const out = [];
    for (const id of order) {
      if (typeof id !== 'string' || seen.has(id) || !this.hosts.some(h => h.id === id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }
  manual(host, vendor, label, enabled = true) {
    return { id: host + '-' + vendor, host, vendor, enabled, ...(labelFor(label) ? { label: labelFor(label) } : {}) };
  }
  describe(imported) {
    const discovered = imported.map(row => ({
      id: row.id, host: row.host, vendor: row.vendor, source: row.source,
      label: this.config.overrides[row.id]?.label || row.label,
      enabled: this.config.overrides[row.id]?.enabled !== false,
    }));
    return {
      ...this.config, discovered, vendors,
      hosts: this.hosts.map(({ id, name }) => ({ id, name })),
    };
  }
  update(change, imported) {
    const next = structuredClone(this.config);
    switch (change?.action) {
      case 'service':
        for (const key of ['collecting', 't3Enabled']) {
          if (typeof change[key] === 'boolean') next[key] = change[key];
        }
        break;
      case 'add': {
        if (!this.validManual(change.host, change.vendor)) throw new Error('Select a supported provider and host');
        const row = this.manual(change.host, change.vendor, change.label);
        if (next.manual.some(a => a.id === row.id)) throw new Error('This host and provider are already configured');
        next.manual.push(row);
        break;
      }
      case 'update': {
        const row = next.manual.find(a => a.id === change.id);
        const found = imported.find(a => a.id === change.id);
        if (!row && !found) throw new Error('Account no longer exists');
        const override = row || (next.overrides[found.id] ??= { enabled: true });
        if (typeof change.enabled === 'boolean') override.enabled = change.enabled;
        if (typeof change.label === 'string') override.label = labelFor(change.label);
        break;
      }
      case 'remove':
        if (!next.manual.some(a => a.id === change.id)) throw new Error('Only manually configured accounts can be removed');
        next.manual = next.manual.filter(a => a.id !== change.id);
        break;
      case 'machineOrder':
        if (!Array.isArray(change.order)) throw new Error('Machine order must be a list of host IDs');
        next.machineOrder = this.normalizeMachineOrder(change.order);
        break;
      default:
        throw new Error('Unknown configuration change');
    }
    if (this.file) {
      const kimiLinks = [...this.kimiLinks].map(([identity, link]) => ({ identity, ...link }));
      saveSettings(path.resolve(this.file), kimiLinks.length ? { ...next, kimiLinks } : next);
    }
    this.config = next;
  }
}

module.exports = { AccountConfig, vendors, legacyAccounts, defaultManual };
