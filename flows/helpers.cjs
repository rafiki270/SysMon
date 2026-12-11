'use strict';
// Shared launch helper for Electron flows. SYSMON_TEST disables real polling,
// logins and autostart; every run gets an isolated userData dir so user
// settings are never touched. Any renderer exception or console error is
// collected and must be asserted empty — a launching window is not a
// rendering board.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('@playwright/test');

const ROOT = path.resolve(__dirname, '..');

function history(now, base, gpu) {
  const out = [];
  for (let i = 24; i >= 0; i--) out.push({ at: now - i * 2500, cpu: base + Math.round(Math.sin(i / 3) * 8), gpu: gpu + Math.round(Math.cos(i / 4) * 5) });
  return out;
}

function baseFixture(now = Date.now()) {
  return {
    initial: {
      machines: [
        { id: 'minis', status: 'live', source: 'local', cores: 16, cpu: 74, gpu: 12, mem: 82, memUsed: 52.4, memTotal: 64, disk: 54, diskFree: 460, uptime: 302400, load: null, topProc: 'Code.exe', topPct: 44, sampledAt: now, history: history(now, 70, 12) },
        { id: 'dictator', status: 'live', source: 'daemon', cores: 10, cpu: 21, gpu: 68, mem: 47, memUsed: 16.1, memTotal: 34.3, disk: 88, diskFree: 127, uptime: 852000, load: 2.1, topProc: 'node', topPct: 12, sampledAt: now, history: history(now, 22, 68) },
        { id: 'umac', status: 'offline', sampledAt: null, history: [] },
        { id: 'maxis', status: 'live', source: 'collector', cores: 32, cpu: 16, gpu: 38, vram: 84.6, vramUsed: 20.3, vramTotal: 24, mem: 23, memUsed: 30.6, memTotal: 134.8, disk: 11, diskFree: 1780, uptime: 6469, load: null, topProc: null, topPct: null, sampledAt: now, history: history(now, 16, 38) },
        { id: 'liberator', status: 'offline', sampledAt: null, history: [] },
        { id: 'rog', status: 'offline', sampledAt: null, history: [] },
        { id: 'build1', status: 'live', source: 'collector', cores: 16, cpu: 44, gpu: null, mem: 51, memUsed: 16.4, memTotal: 32, disk: 39, diskFree: 610, uptime: 432000, load: 1.8, topProc: 'rustc', topPct: 62, sampledAt: now, history: history(now, 44) },
        { id: 'staging', status: 'live', source: 'daemon', cores: 8, cpu: 31, gpu: null, mem: 62, memUsed: 10.1, memTotal: 16, disk: 48, diskFree: 390, uptime: 864000, load: 1.4, topProc: 'node', topPct: 15, sampledAt: now, history: history(now, 31) },
        { id: 'server1', status: 'live', source: 'collector', cores: 32, cpu: 21, gpu: 43, vram: 68, vramUsed: 16.3, vramTotal: 24, mem: 56, memUsed: 35.8, memTotal: 64, disk: 49, diskFree: 544, uptime: 85005, sampledAt: now, history: history(now, 21, 43) },
        { id: 'server2', status: 'live', source: 'collector', cores: 12, cpu: 49, gpu: null, mem: 64, memUsed: 20.5, memTotal: 32, disk: 54, diskFree: 102, uptime: 95004, sampledAt: now, history: history(now, 49) },
      ],
      accounts: [
        { id: 'dictator-Codex', status: 'live', windows: [{ label: 'Codex · weekly', used: 85, resetAt: now + 4.5 * 86400000, main: true }], sampledAt: now },
        { id: 'minis-Codex', status: 'live', windows: [{ label: 'Codex · weekly', used: 100, resetAt: now + 4.5 * 86400000, main: true }, { label: 'gpt-reserve · weekly', used: 0, resetAt: now + 86400000 }], sampledAt: now },
        { id: 'dictator-Claude', status: 'stale', plan: 'Claude Ultra', windows: [{ label: 'five hour', used: 91, resetAt: now + 7200000, main: true }, { label: 'seven day fable', used: 67, resetAt: now + 3 * 86400000 }, { label: 'seven day sonnet', used: 55, resetAt: now + 2 * 86400000 }, { label: 'seven day', used: 12, resetAt: now + 3 * 86400000 }], sampledAt: now - 400000, lastSuccessAt: now - 400000 },
        { id: 'minis-Claude', status: 'auth', message: 'Open Claude Code to sign in', windows: [] },
        { id: 'dictator-Antigravity', status: 'live', windows: [{ label: 'Gemini · weekly', used: 65, resetAt: now + 4 * 86400000, main: true }, { label: 'Claude & GPT · weekly', used: 73, resetAt: now + 5 * 86400000 }, { label: 'Gemini · 5h', used: 4, resetAt: now + 5400000 }], sampledAt: now },
        { id: 'dictator-Grok', status: 'live', windows: [{ label: 'Grok · weekly', used: 25, resetAt: now + 5 * 86400000, main: true }], sampledAt: now },
        { id: 'dictator-Kimi', status: 'live', windows: [{ label: 'Kimi · weekly', used: 6, resetAt: now + 5 * 86400000, main: true }, { label: '5h', used: 23, resetAt: now + 95000 }], sampledAt: now },
        { id: 'dictator-GLM', status: 'live', plan: 'max', windows: [{ label: 'GLM · weekly', used: 56, resetAt: now + 3 * 86400000, main: true }, { label: '5h', used: 0, resetAt: null }], sampledAt: now },
        { id: 'dictator-Muse', status: 'unavailable', message: 'No active subscription', windows: [] },
      ],
    },
  };
}

async function launch(fixture, { userdata } = {}) {
  const dir = userdata || fs.mkdtempSync(path.join(os.tmpdir(), 'sysmon-flow-'));
  fs.mkdirSync(dir, { recursive: true });
  const env = { ...process.env, SYSMON_TEST: '1', SYSMON_USERDATA: dir };
  // Never inherit ELECTRON_RUN_AS_NODE from a host Electron harness.
  delete env.ELECTRON_RUN_AS_NODE;
  if (fixture) {
    const fixtureFile = path.join(dir, 'fixture.json');
    fs.writeFileSync(fixtureFile, JSON.stringify(fixture));
    env.SYSMON_FIXTURE = fixtureFile;
  }
  const app = await _electron.launch({ args: [ROOT], env });
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  await page.waitForSelector('.hdr', { timeout: 20000 });
  return { app, page, errors, dir };
}

module.exports = { launch, baseFixture, ROOT };
