'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Monitor, reconcileAccount, hosts } = require('../app/monitor.cjs');

test('ten machines and nine deduplicated AI accounts; no git/CI state', () => {
  const m = new Monitor();
  const ids = m.state.accounts.map((a) => a.id);
  assert.deepStrictEqual(ids.sort(), [
    'dictator-Antigravity',
    'dictator-Claude',
    'dictator-Codex',
    'dictator-GLM',
    'dictator-Grok',
    'dictator-Kimi',
    'dictator-Muse',
    'minis-Claude',
    'minis-Codex',
  ]);
  assert.ok(!m.state.accounts.some((a) => ['umac', 'maxis', 'liberator', 'rog', 'build1', 'staging', 'server1', 'server2'].includes(a.host)));
  assert.deepStrictEqual(m.state.machines.map((x) => x.id), ['minis', 'dictator', 'umac', 'maxis', 'liberator', 'rog', 'build1', 'staging', 'server1', 'server2']);
  assert.strictEqual(m.state.ci, undefined);
});

test('a reported distro overrides the configured value for older daemons', () => {
  const monitor = new Monitor();
  const host = hosts.find(h => h.id === 'umac');
  monitor.applyMetrics(host, { os: 'LINUX' });
  assert.strictEqual(monitor.machine(host.id).distro, 'ubuntu');
  monitor.applyMetrics(host, { os: 'LINUX', distro: 'debian' });
  assert.strictEqual(monitor.machine(host.id).distro, 'debian');
});

test('applyMetrics stores real values and daemon history; never fabricates', () => {
  const m = new Monitor();
  const host = hosts.find((h) => h.id === 'dictator');
  m.applyMetrics(host, { type: 'metrics', source: 'daemon', cpu: 42.4, mem: 55, disk: 70, uptime: 100, history: [{ at: 1, cpu: 1 }, { at: 2, cpu: null }], sampledAt: Date.now() });
  const s = m.machine('dictator');
  assert.strictEqual(s.status, 'live');
  assert.strictEqual(s.cpu, 42.4);
  assert.strictEqual(s.history.length, 1); // null cpu samples filtered
});

test('collector-source metrics build a local 60s ring', () => {
  const m = new Monitor();
  const host = hosts.find((h) => h.id === 'umac');
  const now = Date.now();
  m.applyMetrics(host, { source: 'collector', cpu: 10, sampledAt: now - 61000 });
  m.applyMetrics(host, { source: 'collector', cpu: 20, gpu: 35, sampledAt: now });
  const s = m.machine('umac');
  assert.strictEqual(s.cpu, 20);
  assert.strictEqual(s.history.length, 1); // older than 60s trimmed
  assert.strictEqual(s.history[0].cpu, 20);
  assert.strictEqual(s.history[0].gpu, 35);
});

test('degrade preserves last valid reading as stale instead of zeroing', () => {
  const m = new Monitor();
  const host = hosts.find((h) => h.id === 'dictator');
  m.applyMetrics(host, { source: 'daemon', cpu: 33, mem: 44, sampledAt: Date.now() });
  m.degrade(host, 'offline');
  const s = m.machine('dictator');
  assert.strictEqual(s.status, 'stale');
  assert.strictEqual(s.cpu, 33);
  assert.strictEqual(s.mem, 44);
});

test('degrade on never-reached host is offline, not stale (including liberator and rog)', () => {
  const m = new Monitor();
  for (const id of ['umac', 'liberator', 'rog']) {
    m.degrade(hosts.find((h) => h.id === id), 'offline');
    assert.strictEqual(m.machine(id).status, 'offline');
    assert.strictEqual(m.machine(id).cpu, undefined);
  }
});

test('reconcileAccount keeps last good windows when provider fails', () => {
  const live = reconcileAccount(null, { vendor: 'Codex', status: 'live', windows: [{ label: 'x', used: 40, resetAt: 1 }], sampledAt: 100 });
  const stale = reconcileAccount(live, { vendor: 'Codex', status: 'unavailable', windows: [] });
  assert.strictEqual(stale.status, 'stale');
  assert.strictEqual(stale.windows.length, 1);
  assert.strictEqual(stale.lastSuccessAt, 100);
  const again = reconcileAccount(stale, { vendor: 'Codex', status: 'live', windows: [{ label: 'x', used: 41, resetAt: 2 }], sampledAt: 200 });
  assert.strictEqual(again.status, 'live');
  assert.strictEqual(again.lastSuccessAt, 200);
});

test('reconcileAccount without history stays explicit unavailable/auth', () => {
  const r = reconcileAccount(null, { vendor: 'Kimi', status: 'auth', message: 'sign in', windows: [] });
  assert.strictEqual(r.status, 'auth');
  const u = reconcileAccount(null, { vendor: 'Muse', status: 'unavailable', message: 'No active subscription', windows: [] });
  assert.strictEqual(u.status, 'unavailable');
  const windows = [{ label: 'Weekly', used: 28 }];
  const signedOut = reconcileAccount({ status: 'live', windows }, { status: 'auth', windows: [] });
  assert.strictEqual(signedOut.status, 'auth');
  assert.deepStrictEqual(signedOut.windows, windows);
});

test('watchdog marks silent live machines stale', () => {
  const m2 = new Monitor();
  m2.applyMetrics(hosts[0], { source: 'local', cpu: 5, sampledAt: Date.now() - 20000 });
  m2.watchdog();
  m2.stop();
  assert.strictEqual(m2.machine(hosts[0].id).status, 'stale');
});

test('refreshAccounts is serviced by the single existing chain — never parallel chains', async () => {
  const reads = [];
  const m = new Monitor({ readAccounts: async (host) => { reads.push(host.id); return []; } });
  m.started = true;
  const host = hosts.find((h) => h.id === 'dictator');
  await m.accounts(host);
  assert.strictEqual(m.timers.size, 1);
  assert.strictEqual(m.accountTimers.size, 1);
  m.refreshAccounts('dictator');
  m.refreshAccounts('dictator');
  m.refreshAccounts('dictator');
  assert.strictEqual(m.timers.size, 1);
  assert.strictEqual(m.accountTimers.size, 1);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(reads.length >= 2, 'refresh was serviced promptly');
  assert.strictEqual(m.timers.size, 1, 'still exactly one chain after servicing');
  m.stop();
  assert.strictEqual(m.timers.size, 0);
});

test('a completed requested refresh advances to the normal deadline — no 5s polling', async () => {
  const reads = [];
  const m = new Monitor({ readAccounts: async (host) => { reads.push(host.id); return []; } });
  m.started = true;
  const host = hosts.find((h) => h.id === 'minis');
  await m.accounts(host);
  m.refreshAccounts('minis');
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(reads.length, 2, 'one initial read + one requested refresh');
  assert.ok(m.accountNext.minis > Date.now() + 60000, `deadline advanced, got ${m.accountNext.minis - Date.now()}ms`);
  await m.accounts(host);
  assert.strictEqual(reads.length, 2);
  m.stop();
});

test('a refresh queued during an in-flight read causes exactly one extra read, then advances', async () => {
  let calls = 0, release;
  const gate = new Promise((r) => { release = r; });
  const m = new Monitor({ readAccounts: async () => { calls += 1; if (calls === 1) await gate; return []; } });
  m.started = true;
  const host = hosts.find((h) => h.id === 'minis');
  const inflight = m.accounts(host);
  m.refreshAccounts('minis');
  assert.strictEqual(m.timers.size, 1);
  release();
  await inflight;
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(calls, 2, 'exactly one extra read for the queued refresh');
  assert.ok(m.accountNext.minis > Date.now() + 60000, 'deadline advanced after the extra read');
  await m.accounts(host);
  assert.strictEqual(calls, 2);
  assert.strictEqual(m.timers.size, 1);
  assert.strictEqual(m.accountTimers.size, 1);
  m.stop();
});

test('remote accounts prefer daemon tunnel when link is in daemon mode and fall back to sshCollect', async () => {
  const host = hosts.find((h) => h.id === 'dictator');
  const calls = [];
  const m = new Monitor({
    daemonAccounts: async (h, vendors) => {
      calls.push(['daemon', h.id, vendors]);
      return [{ vendor: 'Antigravity', status: 'live', windows: [{ label: 'Gemini', used: 10, resetAt: 1000 }], sampledAt: 1234 }];
    },
    sshCollect: async (h, mode) => {
      calls.push(['ssh', h.id, mode]);
      return [{ vendor: 'Antigravity', status: 'auth', windows: [] }];
    },
  });
  m.localId = 'minis';
  m.hostLinks.set('dictator', { mode: 'daemon' });
  await m.accounts(host);
  assert.strictEqual(calls[0][0], 'daemon');
  assert.strictEqual(m.state.accounts.find((a) => a.id === 'dictator-Antigravity').status, 'live');
  m.stop();

  const fallbackCalls = [];
  const m2 = new Monitor({
    daemonAccounts: async () => { throw new Error('http 404'); },
    sshCollect: async (h, mode) => {
      fallbackCalls.push(['ssh', h.id, mode]);
      return [{ vendor: 'Codex', status: 'live', windows: [{ label: 'Weekly', used: 25, resetAt: 2000 }], sampledAt: 5678 }];
    },
  });
  m2.localId = 'minis';
  m2.hostLinks.set('dictator', { mode: 'daemon' });
  await m2.accounts(host);
  assert.strictEqual(fallbackCalls.length, 1);
  assert.strictEqual(m2.state.accounts.find((a) => a.id === 'dictator-Codex').status, 'live');
  m2.stop();
});
