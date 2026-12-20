'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  layouts,
  machineLayouts,
  DEFAULT_FLIP_SECONDS,
  normalizeFlipSeconds,
  normalizeMachineOrder,
  loadSettings,
  saveSettings,
  chooseDisplay,
  resolvePlacement,
  fitWindowBounds,
} = require('../app/settings.cjs');

test('layouts include the three machine boards, AI accounts, and settings screen', () => {
  assert.deepStrictEqual(machineLayouts, ['radial', 'bars', 'numerals']);
  assert.deepStrictEqual(layouts, ['radial', 'bars', 'numerals', 'accounts', 'settings']);
  assert.strictEqual(DEFAULT_FLIP_SECONDS, 5);
});

test('normalizeFlipSeconds clamps 0..300 and defaults invalid values to 5', () => {
  assert.strictEqual(normalizeFlipSeconds(undefined), 5);
  assert.strictEqual(normalizeFlipSeconds(null), 5);
  assert.strictEqual(normalizeFlipSeconds(''), 5);
  assert.strictEqual(normalizeFlipSeconds(false), 5);
  assert.strictEqual(normalizeFlipSeconds(-3), 5);
  assert.strictEqual(normalizeFlipSeconds(0), 0);
  assert.strictEqual(normalizeFlipSeconds(12), 12);
  assert.strictEqual(normalizeFlipSeconds(999), 300);
});

test('loadSettings defaults to radial, 5s flip, null display, and empty machineOrder on missing/corrupt file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sysmon-set-'));
  const def = { layout: 'radial', machineLayout: 'radial', flipSeconds: 5, displayId: null, machineOrder: [] };
  assert.deepStrictEqual(loadSettings(path.join(dir, 'none.json')), def);
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, 'not json');
  assert.deepStrictEqual(loadSettings(bad), def);
  const wrong = path.join(dir, 'wrong.json');
  fs.writeFileSync(wrong, JSON.stringify({ layout: 'bogus', machineLayout: 'nope', flipSeconds: 'bad', displayId: 'x', machineOrder: 'bad' }));
  assert.deepStrictEqual(loadSettings(wrong), def);
});

test('save/load roundtrip persists layout, machineLayout, flipSeconds, displayId, and machineOrder atomically', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sysmon-set-'));
  const file = path.join(dir, 'settings.json');
  saveSettings(file, { layout: 'accounts', machineLayout: 'numerals', flipSeconds: 15, displayId: 7, machineOrder: ['dictator', 'minis'] });
  assert.deepStrictEqual(loadSettings(file), { layout: 'accounts', machineLayout: 'numerals', flipSeconds: 15, displayId: 7, machineOrder: ['dictator', 'minis'] });
  assert.deepStrictEqual(normalizeMachineOrder(['dictator', 'dictator', '', 12, ' maxis ']), ['dictator', 'maxis']);
  assert.ok(!fs.existsSync(file + '.tmp'));
  if (process.platform !== 'win32') assert.strictEqual((fs.statSync(file).mode & 0o777).toString(8), '600');
});

test('chooseDisplay prefers saved, then non-primary, then first', () => {
  const displays = [{ id: 1 }, { id: 2 }, { id: 3 }];
  assert.strictEqual(chooseDisplay(displays, 1, 3).id, 3);
  assert.strictEqual(chooseDisplay(displays, 1, 99).id, 2);
  assert.strictEqual(chooseDisplay(displays, 1, null).id, 2);
  assert.strictEqual(chooseDisplay([{ id: 1 }], 1, null).id, 1);
});

test('resolvePlacement: zero displays is a normal window with no target', () => {
  const p = resolvePlacement([], null, 7);
  assert.deepStrictEqual(p, { mode: 'normal', display: null, remember: false });
});

test('resolvePlacement: a single display is always a normal window, never fullscreen', () => {
  const only = { id: 1 };
  assert.deepStrictEqual(resolvePlacement([only], 1, null), { mode: 'normal', display: only, remember: false });
  assert.deepStrictEqual(resolvePlacement([only], 1, 1), { mode: 'normal', display: only, remember: false });
  assert.deepStrictEqual(resolvePlacement([only], 1, 99), { mode: 'normal', display: only, remember: false });
});

test('resolvePlacement: multiple displays fullscreen the saved, else first non-primary', () => {
  const displays = [{ id: 1 }, { id: 2 }, { id: 3 }];
  assert.deepStrictEqual(resolvePlacement(displays, 1, 3), { mode: 'fullscreen', display: displays[2], remember: false });
  assert.deepStrictEqual(resolvePlacement(displays, 1, 99), { mode: 'fullscreen', display: displays[1], remember: false });
  assert.deepStrictEqual(resolvePlacement(displays, 1, null), { mode: 'fullscreen', display: displays[1], remember: true });
  assert.deepStrictEqual(resolvePlacement(displays, 1, 1), { mode: 'fullscreen', display: displays[0], remember: false });
});

test('fitWindowBounds centers within the work area and clamps oversized windows', () => {
  assert.deepStrictEqual(fitWindowBounds({ x: 1920, y: 0, width: 1920, height: 1040 }, 1600, 900), { x: 2080, y: 70, width: 1600, height: 900 });
  assert.deepStrictEqual(fitWindowBounds({ x: 0, y: 0, width: 1280, height: 800 }, 1600, 900), { x: 0, y: 0, width: 1280, height: 800 });
  assert.deepStrictEqual(fitWindowBounds({ x: 0, y: 0, width: 1920, height: 1080 }, 100, 50), { x: 800, y: 440, width: 320, height: 200 });
});
