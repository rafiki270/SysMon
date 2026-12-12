'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');

const run = promisify(execFile);
const AUTH_TTL_MS = 55 * 60 * 1000;
const USAGE_INTERVAL_MS = 5 * 60 * 1000;
const vendorNames = {
  codex: 'Codex', claudeAgent: 'Claude', 'claude-glm': 'GLM', antigravity: 'Antigravity',
  grok: 'Grok', 'kimi-code': 'Kimi', muse: 'Muse', pi: 'Pi',
};
const displayNames = { GLM: 'Claude (GLM)', Kimi: 'Kimi Code', Muse: 'Muse Code' };

function safeId(value) {
  return /^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(value) ? value
    : createHash('sha256').update(String(value)).digest('hex').slice(0, 24);
}

function windowsFor(windows = []) {
  return windows.filter(w => typeof w.label === 'string' && Number.isFinite(w.usedPercent)).map(w => ({
    label: w.label,
    kind: w.kind,
    used: Math.max(0, Math.min(100, w.usedPercent)),
    resetAt: Date.parse(w.resetsAt) || null,
  }));
}

function quotaRow({ id, host, vendor, label, plan, limits, source, auth }) {
  const windows = windowsFor(limits?.windows);
  const needsSignIn = auth === 'unauthenticated' || limits?.needsUsageAccess;
  return {
    id, host, vendor, label, plan, windows, source,
    status: needsSignIn ? 'auth' : windows.length ? 'live' : 'unavailable',
    sampledAt: Date.parse(limits?.checkedAt) || null,
    message: limits?.needsUsageAccess ? 'Allow usage access in T3 Code'
      : auth === 'unauthenticated' ? 'Sign in through T3 Code' : windows.length ? null : 'T3 Code has no quota reading',
  };
}

function accountRows(config, sources, host) {
  const instances = config.settings?.providerInstances || {};
  const rows = (config.providers || []).filter(p => p.status !== 'disabled' || Object.hasOwn(instances, p.instanceId)).map(p => {
    const vendor = vendorNames[p.instanceId] || vendorNames[p.driver] || p.displayName || p.driver;
    return quotaRow({
      id: 't3-' + safeId(p.instanceId), host, vendor,
      label: p.displayName || displayNames[vendor] || vendor,
      plan: p.auth?.plan, limits: p.usageLimits, source: 'T3 Code', auth: p.auth?.status,
    });
  });
  for (const source of sources) {
    const accounts = source.quotaAccounts || source.accounts || [];
    for (const a of accounts) {
      const vendor = vendorNames[a.providerInstanceId] || vendorNames[a.driver] || a.label || a.driver || 'T3 Code';
      rows.push(quotaRow({
        id: 't3-source-' + safeId(source.id) + '-' + safeId(a.id),
        host, vendor, label: a.label || displayNames[vendor] || vendor, plan: a.plan,
        limits: a.usageLimits || { windows: a.windows, checkedAt: source.checkedAt },
        source: source.label || 'T3 Code',
      }));
    }
  }
  return rows;
}

function usageRows(summary) {
  const groups = new Map();
  for (const b of summary.buckets || []) {
    if (typeof b.provider !== 'string' || typeof b.model !== 'string') continue;
    const key = JSON.stringify([b.provider, b.model]);
    let row = groups.get(key);
    if (!row) {
      row = { provider: b.provider, model: b.model, inputTokens: 0, outputTokens: 0, costUsd: 0, records: 0, unpricedRecords: 0 };
      groups.set(key, row);
    }
    row.inputTokens += (b.totals?.uncachedInputTokens || 0) + (b.totals?.cachedInputTokens || 0) + (b.totals?.cacheCreationTokens || 0);
    row.outputTokens += b.totals?.outputTokens || 0;
    row.costUsd += b.costUsd || 0;
    row.records += b.records || 0;
    row.unpricedRecords += b.unpricedRecords || 0;
  }
  return {
    status: summary.refreshing ? 'refreshing' : 'live', readAt: summary.readAt,
    sinceDay: summary.sinceDay, untilDay: summary.untilDay,
    models: [...groups.values()].sort((a, b) => b.inputTokens + b.outputTokens - a.inputTokens - a.outputTokens),
    sources: (summary.sources || []).reduce((counts, s) => {
      counts[s.status] = (counts[s.status] || 0) + 1;
      return counts;
    }, Object.create(null)),
    accessRequired: (summary.accessRequests || []).length,
  };
}

function dateRange(now = new Date()) {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const day = new Date(now);
  day.setDate(day.getDate() - 29);
  return { sinceDay: format.format(day), untilDay: format.format(now), timeZone };
}

function readRpc(socketUrl, token, summaryInput, signal) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(socketUrl, { headers: { authorization: 'Bearer ' + token } });
    let config, sources, summary, finished = false;
    const send = message => socket.send(JSON.stringify(message));
    const request = (id, tag, payload) => send({ _tag: 'Request', id, tag, payload, headers: [] });
    function finish() {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      socket.close();
      if (config) resolve({ config, sources: sources || [], summary });
      else reject(new Error('T3 Code account data unavailable'));
    }
    const timer = setTimeout(finish, 12000);
    signal?.addEventListener('abort', finish, { once: true });
    socket.addEventListener('open', () => {
      request('1', 'subscribeServerConfig', { omitKeybindings: true, workspaceSnapshotsOnDemand: true, usageLimitSources: true });
      if (summaryInput) request('2', 'server.getUsageSummary', summaryInput);
    });
    socket.addEventListener('message', event => {
      try {
        const packet = JSON.parse(event.data);
        for (const message of Array.isArray(packet) ? packet : [packet]) {
          if (message._tag === 'Chunk' && message.requestId === '1') {
            for (const value of message.values) {
              if (value.type === 'snapshot') {
                config = value.config;
                sources = config.usageLimitSources ?? sources;
              }
              if (value.type === 'usageLimitSourcesUpdated') sources = value.payload.sources;
            }
            send({ _tag: 'Ack', requestId: message.requestId });
          }
          if (message._tag === 'Exit' && message.requestId === '2') summary = message.exit.value || null;
          if (message._tag === 'Exit' && message.requestId === '1' && !config) return finish();
        }
        if (config && (sources !== undefined || !Object.keys(config.settings?.usageLimitSources || {}).length) &&
            (!summaryInput || summary !== undefined)) finish();
      } catch { finish(); }
    });
    socket.addEventListener('close', finish);
    socket.addEventListener('error', finish);
  });
}

class T3Usage {
  constructor({ root = process.env.T3CODE_HOME || path.join(os.homedir(), '.t3'), cli = process.env.SYSMON_T3_CLI, host }) {
    this.root = root;
    this.cli = cli || path.join(root, 'bin', process.platform === 'win32' ? 't3.cmd' : 't3');
    this.host = host;
    this.token = null;
    this.expiresAt = 0;
    this.nextSummary = 0;
  }

  async read(signal) {
    const runtime = JSON.parse(fs.readFileSync(path.join(this.root, 'userdata', 'server-runtime.json'), 'utf8'));
    const origin = new URL(runtime.origin);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.protocol !== 'http:') {
      throw new Error('T3 Code must have a local HTTP origin');
    }
    if (!this.token || this.expiresAt <= Date.now() || this.startedAt !== runtime.startedAt) {
      const { stdout } = await run(this.cli, [
        'auth', 'session', 'issue', '--base-dir', this.root, '--scope', 'orchestration:read',
        '--scope', 'diagnostics:read', '--ttl', '1h', '--label', 'SysMon usage reader', '--token-only',
      ], { timeout: 10000, maxBuffer: 16384, signal });
      this.token = stdout.trim();
      this.expiresAt = Date.now() + AUTH_TTL_MS;
      this.startedAt = runtime.startedAt;
    }
    const url = new URL('/ws?orchestrationProtocol=2&clientCapabilities=httpUsageLimitSources', origin);
    url.protocol = 'ws:';
    const includeUsage = this.nextSummary <= Date.now();
    const snapshot = await readRpc(url, this.token, includeUsage ? {
      ...dateRange(), provisional: true, maxStaleMs: USAGE_INTERVAL_MS,
    } : null, signal);
    if (snapshot.summary) this.nextSummary = Date.now() + (snapshot.summary.refreshing ? 30000 : USAGE_INTERVAL_MS);
    return {
      accounts: accountRows(snapshot.config, snapshot.sources, this.host),
      usage: snapshot.summary ? usageRows(snapshot.summary) : undefined,
    };
  }
}

module.exports = { T3Usage, accountRows, usageRows, dateRange };
