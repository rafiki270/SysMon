'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
process.env.SYSMON_DAEMON_PORT = '17399';
const { Daemon, memory, disk } = require('../daemon/sysmon-daemon.cjs');
const ws = require('../daemon/ws.cjs');

test('memory and disk return real positive numbers', () => {
  const m = memory();
  assert.ok(m.total > 0 && m.used >= 0 && m.used <= m.total);
  const d = disk();
  assert.ok(d.total > 0 && d.free >= 0);
});

test('daemon sample produces truthful metric shape without fabricating cpu', async () => {
  const d = new Daemon({ interval: 250 });
  const s = await d.sample();
  assert.ok(['MAC', 'LINUX', 'WINDOWS'].includes(s.os) || typeof s.os === 'string');
  assert.strictEqual(s.hostname, os.hostname());
  assert.ok(s.cores >= 1);
  assert.ok(s.mem > 0 && s.mem <= 100);
  assert.ok(s.uptime > 0);
  assert.ok(s.sampledAt > 0);
  // cpu is a real delta; first sample may legitimately be null
  assert.ok(s.cpu === null || (s.cpu >= 0 && s.cpu <= 100));
  const s2 = await d.sample();
  assert.ok(s2.cpu === null || (s2.cpu >= 0 && s2.cpu <= 100));
  assert.ok(s2.sampledAt >= s.sampledAt);
});

test('VRAM comes back after a failed nvidia-smi probe', { skip: process.platform === 'win32' }, async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sysmon-smi-'));
  const oldPath = process.env.PATH;
  const smi = path.join(dir, 'nvidia-smi');
  try {
    fs.writeFileSync(smi, '#!/bin/sh\nexit 9\n', { mode: 0o755 });
    process.env.PATH = `${dir}${path.delimiter}${oldPath}`;
    const d = new Daemon();
    assert.notStrictEqual((await d.gpu()).vram, 50); // Macs fall back to their shared memory
    fs.writeFileSync(smi, '#!/bin/sh\necho "5, 12288, 24576"\n', { mode: 0o755 });
    for (let i = 0; i < 11; i++) assert.notStrictEqual((await d.gpu()).vram, 50);
    const g = await d.gpu();
    assert.strictEqual(g.vram, 50);
    assert.strictEqual(g.vramTotal, 24);
  } finally {
    process.env.PATH = oldPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('history ring trims to 60s window', async () => {
  const d = new Daemon({ interval: 100, historyMs: 60000 });
  const old = Date.now() - 120000;
  d.history = [{ at: old, cpu: 50 }, { at: Date.now() - 500, cpu: 10 }];
  await d.sample();
  assert.ok(d.history.every((x) => x.at > Date.now() - 60000));
  assert.ok(!d.history.some((x) => x.at === old));
});

test('daemon serves hello on connect and broadcasts ticks', async () => {
  const d = new Daemon({ interval: 300 });
  await d.start();
  try {
    await d.sample();
    const c = await ws.connect({ port: 17399 });
    const first = JSON.parse(await new Promise((r) => c.on('message', r)));
    assert.strictEqual(first.type, 'metrics');
    assert.ok(Array.isArray(first.history));
    // GPU is a real percentage or an explicit null, in the reading and its history
    assert.ok(first.gpu === null || (first.gpu >= 0 && first.gpu <= 100));
    assert.ok(first.history.every((x) => 'gpu' in x));
    assert.ok('vram' in first);
    const pushed = JSON.parse(await new Promise((r) => c.on('message', r)));
    assert.ok(pushed.sampledAt >= first.sampledAt);
    c.close();
  } finally { d.stop(); }
});

test('health endpoint answers on loopback', async () => {
  const d = new Daemon({ interval: 5000 });
  await d.start();
  try {
    const body = await new Promise((resolve, reject) => {
      require('node:http').get('http://127.0.0.1:17399/health', (res) => {
        let b = ''; res.on('data', (x) => b += x); res.on('end', () => resolve(b));
      }).on('error', reject);
    });
    assert.strictEqual(JSON.parse(body).ok, true);
  } finally { d.stop(); }
});

test('accounts endpoint serves JSON on loopback, filters vendors, and rejects browser Origin', async () => {
  let seenVendors = null;
  const d = new Daemon({
    interval: 5000,
    readAccounts: async (vendors) => {
      seenVendors = vendors;
      return [{ vendor: 'Antigravity', status: 'live', windows: [{ label: 'Gemini', used: 20, resetAt: 1000 }] }];
    },
  });
  await d.start();
  try {
    const http = require('node:http');
    const ok = await new Promise((resolve, reject) => {
      http.get('http://127.0.0.1:17399/accounts?vendors=Antigravity,GLM', (res) => {
        let b = ''; res.on('data', (x) => b += x); res.on('end', () => resolve({ status: res.statusCode, body: b }));
      }).on('error', reject);
    });
    assert.strictEqual(ok.status, 200);
    assert.deepStrictEqual(seenVendors, ['Antigravity', 'GLM']);
    assert.strictEqual(JSON.parse(ok.body)[0].vendor, 'Antigravity');

    const forbidden = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: 17399, path: '/accounts', headers: { Origin: 'https://evil.example' } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      }).on('error', reject);
    });
    assert.strictEqual(forbidden, 403);
  } finally { d.stop(); }
});
