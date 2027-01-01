'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const ws = require('../daemon/ws.cjs');

const SRC = path.join(__dirname, '..', 'daemon', 'native', 'sysmon-daemon.c');

function compileNative(outDir) {
  const isWin = process.platform === 'win32';
  const isMac = process.platform === 'darwin';
  const bin = path.join(outDir, isWin ? 'sysmon-daemon.exe' : 'sysmon-daemon');
  const compilers = isWin ? ['clang', 'gcc'] : ['cc', 'clang', 'gcc'];
  for (const cc of compilers) {
    const args = isWin
      ? ['-Os', '-Wall', '-Wextra', SRC, '-o', bin, '-lws2_32', '-lpdh', '-ladvapi32', '-lpsapi']
      : isMac
        ? ['-Os', '-Wall', '-Wextra', SRC, '-o', bin, '-framework', 'IOKit', '-framework', 'CoreFoundation']
        : ['-Os', '-Wall', '-Wextra', SRC, '-o', bin, '-lm'];
    const r = spawnSync(cc, args, { encoding: 'utf8', windowsHide: true });
    if (!r.error && r.status === 0 && fs.existsSync(bin)) return { bin, cc };
    if (!r.error && r.status !== 0) {
      throw new Error(`${cc} failed (${r.status}): ${r.stderr || r.stdout}`);
    }
  }
  return null;
}

function httpGet(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: reqPath, headers }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

test('native C daemon serves health, WebSocket metrics, and Origin security checks', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sysmon-native-'));
  let child = null;
  try {
    const built = compileNative(tmpDir);
    if (!built) {
      t.skip('no C compiler available on test worker');
      return;
    }

    const port = 17401;
    child = spawn(built.bin, [], {
      env: { ...process.env, SYSMON_DAEMON_PORT: String(port), SYSMON_DAEMON_INTERVAL: '250' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    await new Promise((resolve, reject) => {
      let stderr = '';
      const timer = setTimeout(() => reject(new Error(`native daemon startup timeout: ${stderr}`)), 8000);
      child.stdout.on('data', (d) => {
        if (d.toString().includes('listening on 127.0.0.1')) { clearTimeout(timer); resolve(); }
      });
      child.stderr.on('data', (d) => { stderr += d.toString(); });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`exited ${code}: ${stderr}`)); });
    });

    // 1. /health
    const health = await httpGet(port, '/health');
    assert.strictEqual(health.status, 200);
    const hjson = JSON.parse(health.body);
    assert.strictEqual(hjson.ok, true);
    assert.ok(typeof hjson.sampledAt === 'number' && hjson.sampledAt > 0);

    // 2. Origin rejected on WebSocket upgrade and /accounts
    await assert.rejects(ws.connect({ port, headers: { Origin: 'https://evil.example' } }), /upgrade refused|closed|Error/);
    const accForbidden = await httpGet(port, '/accounts', { Origin: 'https://evil.example' });
    assert.strictEqual(accForbidden.status, 403);

    // 3. /accounts without collector.cjs returns 501
    const accMissing = await httpGet(port, '/accounts');
    assert.strictEqual(accMissing.status, 501);

    // 4. WebSocket streams metrics snapshots with real values and CPU delta
    const conn = await ws.connect({ port });
    try {
      const first = JSON.parse(await new Promise((r) => conn.once('message', r)));
      assert.strictEqual(first.type, 'metrics');
      assert.ok(['MAC', 'LINUX', 'WINDOWS'].includes(first.os));
      assert.ok(first.cores >= 1);
      assert.ok(first.mem > 0 && first.mem <= 100);
      assert.ok(first.disk > 0 && first.disk <= 100);
      assert.ok(first.uptime >= 0);
      assert.ok(Array.isArray(first.history) && first.history.length >= 1);
      assert.ok('vram' in first && 'gpu' in first);
      if (process.platform === 'darwin' && process.arch === 'arm64' && first.gpu !== null) {
        assert.ok(first.vramUsed > 0 && first.vramUsed <= first.vramTotal);
        assert.strictEqual(first.vramTotal, os.totalmem() / 2 ** 30);
      }

      const second = JSON.parse(await new Promise((r) => conn.once('message', r)));
      assert.strictEqual(second.type, 'metrics');
      assert.ok(second.sampledAt >= first.sampledAt);
      assert.ok(second.cpu !== null && second.cpu >= 0 && second.cpu <= 100, `expected numeric cpu delta, got ${second.cpu}`);
    } finally {
      conn.close();
    }
  } finally {
    if (child && child.exitCode === null) {
      child.kill();
      await new Promise((r) => child.once('exit', r));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// Windows searches the daemon's own directory first, so a stand-in nvidia-smi.exe can sit beside it.
test('native Windows daemon recovers VRAM after nvidia-smi fails', { skip: process.platform !== 'win32' }, async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sysmon-native-smi-'));
  let child = null;
  let conn = null;
  try {
    const built = compileNative(tmpDir);
    if (!built) { t.skip('no C compiler available on test worker'); return; }
    const ready = path.join(tmpDir, 'ready');
    const src = path.join(tmpDir, 'smi.c');
    fs.writeFileSync(src, `#include <stdio.h>
#include <stdlib.h>
int main(void) {
  FILE *f = fopen(getenv("FAKE_SMI_READY"), "r");
  if (!f) return 9;
  puts("5, 12288, 24576");
  return 0;
}
`);
    const r = spawnSync(built.cc, [src, '-o', path.join(tmpDir, 'nvidia-smi.exe')], { encoding: 'utf8', windowsHide: true });
    assert.strictEqual(r.status, 0, r.stderr);

    const port = 17402;
    child = spawn(built.bin, [], {
      env: { ...process.env, SYSMON_DAEMON_PORT: String(port), SYSMON_DAEMON_INTERVAL: '250', FAKE_SMI_READY: ready },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('native daemon startup timeout')), 8000);
      child.stdout.on('data', (d) => {
        if (d.toString().includes('listening on 127.0.0.1')) { clearTimeout(timer); resolve(); }
      });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`exited ${code}`)); });
    });
    conn = await ws.connect({ port });
    const next = () => new Promise((resolve) => conn.once('message', (m) => resolve(JSON.parse(m))));
    assert.strictEqual((await next()).vram, null);
    fs.writeFileSync(ready, '');
    let last;
    for (let i = 0; i < 40; i++) { last = await next(); if (last.vram !== null) break; }
    assert.strictEqual(last.vram, 50);
    assert.strictEqual(last.vramTotal, 24);
  } finally {
    if (conn) conn.close();
    if (child && child.exitCode === null) {
      child.kill();
      await new Promise((r) => child.once('exit', r));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
