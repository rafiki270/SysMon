'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { AccountConfig } = require('../app/accounts.cjs');
const { Monitor, hosts } = require('../app/monitor.cjs');
const { startDashboard } = require('../app/server.cjs');
const { request } = require('../app/dashboard-client.cjs');
const { accountRows, usageRows, dateRange } = require('../app/t3-usage.cjs');

test('dashboard authenticates reads and mutations, persists account changes, and omits SSH routing', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sysmon-dashboard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'accounts.json');
  const accountConfig = new AccountConfig(file, hosts);
  const monitor = new Monitor({ accountConfig });
  const service = await startDashboard({ monitor, token: 'test-dashboard-key', port: 0 });
  t.after(() => service.stop());
  const active = service.local;
  await assert.rejects(request({ ...active, token: 'wrong' }, 'snapshot'), /cannot access the SysMon dashboard/);
  assert.equal((await fetch(active.url + '/v1/snapshot', { headers: { Origin: 'https://other.example', Authorization: 'Bearer ' + active.token } })).status, 403);
  await assert.rejects(request(active, 'accounts', { action: 'add', host: 'elsewhere', vendor: 'Codex' }), /supported provider/);
  await request(active, 'accounts', { action: 'add', host: 'maxis', vendor: 'Codex', label: 'Work Codex' });
  await request(active, 'accounts', { action: 'update', id: 'minis-Claude', enabled: false });
  const snapshot = await request(active, 'snapshot');
  assert.equal(snapshot.accounts.find(a => a.id === 'maxis-Codex').label, 'Work Codex');
  assert.equal(snapshot.accounts.some(a => a.id === 'minis-Claude'), false);
  assert.equal(Object.hasOwn(snapshot.machines[0], 'ssh'), false);
  const reloaded = new AccountConfig(file, hosts);
  assert.equal(reloaded.config.manual.find(a => a.id === 'minis-Claude').enabled, false);
  await request(active, 'accounts', { action: 'remove', id: 'maxis-Codex' });
  assert.equal((await request(active, 'snapshot')).accounts.some(a => a.id === 'maxis-Codex'), false);
  await request(active, 'accounts', { action: 'service', collecting: false });
  assert.equal((await request(active, 'snapshot')).service.collecting, false);
  await assert.rejects(request(active, 'accounts', { action: 'machineOrder', order: 'not-an-array' }), /list of host IDs/);
  await request(active, 'accounts', { action: 'machineOrder', order: ['dictator', 'maxis', 'unknown', 'dictator'] });
  assert.deepEqual((await request(active, 'snapshot')).machineOrder, ['dictator', 'maxis']);
  assert.deepEqual(new AccountConfig(file, hosts).config.machineOrder, ['dictator', 'maxis']);
});

test('Kimi joins verified and linked readings, keeps distinct identities and hides the fingerprint', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sysmon-kimi-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const identity = 'a'.repeat(64);
  const other = 'b'.repeat(64);
  const sourceId = 't3-source-coding-kimi-code';
  const file = path.join(dir, 'accounts.json');
  fs.writeFileSync(file, JSON.stringify({ kimiLinks: [
    { identity, hosts: ['maxis', 'missing'], sources: [sourceId] },
  ] }));
  const monitor = new Monitor({ accountConfig: new AccountConfig(file, hosts) });
  const windows = [{ label: 'Monthly', used: 9, resetAt: 1766000000000 }];
  const account = { vendor: 'Kimi', status: 'live', windows, sampledAt: 100 };
  const mac = { ...account, id: 'dictator-Kimi', host: 'dictator', identity };
  monitor.manualRows.set(mac.id, mac);
  monitor.imported = [{ ...account, id: sourceId, host: 'dictator', source: 'Coding plans' }];
  monitor.changeAccounts({ action: 'service', t3Enabled: true });
  assert.deepEqual(new AccountConfig(file, hosts).kimiLinks.get(identity).hosts, ['maxis']);
  const service = await startDashboard({ monitor, token: 'test-dashboard-key', port: 0 });
  t.after(() => service.stop());
  const list = async () => (await request(service.local, 'snapshot')).accounts.filter(a => a.vendor === 'Kimi');
  const [shared] = await list();
  assert.deepEqual(shared.hosts, ['dictator', 'maxis']);
  assert.deepEqual(shared.windows, windows);
  assert.equal((await list()).length, 1);
  assert.equal(JSON.stringify(shared).includes(identity), false);
  const maxis = { ...account, id: 'maxis-Kimi', host: 'maxis', sampledAt: 200 };
  monitor.manualRows.set(maxis.id, { ...maxis, identity: other });
  monitor.rebuildAccounts();
  assert.deepEqual((await list()).map(row => row.hosts ?? [row.host]), [['dictator'], ['maxis']]);
  monitor.manualRows.set(maxis.id, { ...maxis, identity, windows: [{ ...windows[0], used: 10 }] });
  monitor.rebuildAccounts();
  const reconciled = await list();
  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0].windows[0].used, 10);
});

test('T3 imports separate instances and source accounts and only emits dashboard usage fields', () => {
  const limits = {
    checkedAt: '2026-12-11T12:00:00.000Z',
    credentialFingerprint: 'private',
    windows: [{ label: 'Weekly', kind: 'weekly', usedPercent: 85, resetsAt: '2026-12-15T12:00:00Z' }],
  };
  const instances = [
    { instanceId: 'claudeAgent', driver: 'claudeAgent', usageLimits: limits },
    { instanceId: 'claude_work', driver: 'claudeAgent', displayName: 'Work Claude', usageLimits: limits },
    { instanceId: 'claude_out', driver: 'claudeAgent', auth: { status: 'unauthenticated' }, usageLimits: limits },
    { instanceId: 'unused', driver: 'cursor', status: 'disabled' },
  ];
  const accounts = accountRows({ providers: instances }, [{
    id: 'subscriptions', label: 'Subscriptions', quotaAccounts: [{ id: 'coding', label: 'Coding plan', windows: limits.windows }],
  }], 'dictator');
  assert.deepEqual(accounts.map(a => a.id), ['t3-claudeAgent', 't3-claude_work', 't3-claude_out', 't3-source-subscriptions-coding']);
  assert.equal(accounts[0].windows[0].used, 85);
  assert.equal(accounts[2].status, 'auth');
  assert.equal(JSON.stringify(accounts).includes('private'), false);
  const m = new Monitor();
  m.imported = accounts;
  m.rebuildAccounts();
  assert.equal(m.state.accounts.some(a => a.id === 'dictator-Claude'), false);
  m.changeAccounts({ action: 'update', id: 't3-claude_work', enabled: false });
  assert.equal(m.state.accounts.some(a => a.id === 't3-claude_work'), false);
  m.changeAccounts({ action: 'service', t3Enabled: false });
  assert.equal(m.state.accounts.some(a => a.id === 'dictator-Claude'), true);

  const bucket = { provider: 'codex', model: 'example', sourcePath: '/private/file', costUsd: 1.25,
    totals: { uncachedInputTokens: 1, cachedInputTokens: 2, cacheCreationTokens: 3, outputTokens: 4, reasoningTokens: 3 }, records: 1 };
  const usage = usageRows({ buckets: [bucket, bucket], sources: [{ status: 'ready' }] });
  assert.deepEqual(usage.models, [{
    provider: 'codex', model: 'example', inputTokens: 12, outputTokens: 8, costUsd: 2.5, records: 2, unpricedRecords: 0,
  }]);
  assert.equal(JSON.stringify(usage).includes('/private'), false);
  assert.match(dateRange().sinceDay, /^\d{4}-\d{2}-\d{2}$/);
});
