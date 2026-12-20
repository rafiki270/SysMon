const fs = require('node:fs');
const path = require('node:path');

const machineLayouts = ['radial', 'bars', 'numerals'];
const layouts = [...machineLayouts, 'accounts', 'settings'];
const DEFAULT_FLIP_SECONDS = 5;
const MAX_FLIP_SECONDS = 300;

function normalizeFlipSeconds(v) {
  if (v == null || v === '' || typeof v === 'boolean') return DEFAULT_FLIP_SECONDS;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_FLIP_SECONDS;
  return Math.min(MAX_FLIP_SECONDS, Math.round(n));
}

function normalizeMachineOrder(v) {
  if (!Array.isArray(v)) return [];
  const seen = new Set();
  const out = [];
  for (const id of v) {
    if (typeof id !== 'string') continue;
    const trimmed = id.trim();
    if (!trimmed || trimmed.length > 64 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function loadSettings(file) {
  try {
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    const layout = layouts.includes(r.layout) && r.layout !== 'settings' ? r.layout : 'radial';
    const machineLayout = machineLayouts.includes(r.machineLayout)
      ? r.machineLayout
      : (machineLayouts.includes(layout) ? layout : 'radial');
    return {
      layout,
      machineLayout,
      flipSeconds: normalizeFlipSeconds(r.flipSeconds),
      displayId: Number.isInteger(r.displayId) ? r.displayId : null,
      machineOrder: normalizeMachineOrder(r.machineOrder),
    };
  } catch {
    return { layout: 'radial', machineLayout: 'radial', flipSeconds: DEFAULT_FLIP_SECONDS, displayId: null, machineOrder: [] };
  }
}

function saveSettings(file, settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(settings), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}

function chooseDisplay(displays, primaryId, savedId) {
  return displays.find(d => d.id === savedId) || displays.find(d => d.id !== primaryId) || displays[0];
}

// Window placement policy: 2+ displays -> kiosk fullscreen on the remembered
// (or first non-primary) display; 1 or 0 connected displays -> normal framed
// window. `remember` is true only when a fullscreen target was picked without
// matching the saved preference, so falling back to a remaining display never
// overwrites the remembered (temporarily absent) display id.
function resolvePlacement(displays, primaryId, savedId) {
  if (!displays.length) return { mode: 'normal', display: null, remember: false };
  if (displays.length === 1) return { mode: 'normal', display: displays[0], remember: false };
  const d = displays.find(x => x.id === savedId) || displays.find(x => x.id !== primaryId) || displays[0];
  return { mode: 'fullscreen', display: d, remember: savedId == null };
}

// Center a window of the given size inside the work area, clamped to fit.
function fitWindowBounds(workArea, width, height) {
  const w = Math.min(workArea.width, Math.max(320, width));
  const h = Math.min(workArea.height, Math.max(200, height));
  return { x: workArea.x + Math.round((workArea.width - w) / 2), y: workArea.y + Math.round((workArea.height - h) / 2), width: w, height: h };
}

module.exports = {
  layouts,
  machineLayouts,
  DEFAULT_FLIP_SECONDS,
  MAX_FLIP_SECONDS,
  normalizeFlipSeconds,
  normalizeMachineOrder,
  loadSettings,
  saveSettings,
  chooseDisplay,
  resolvePlacement,
  fitWindowBounds,
};
