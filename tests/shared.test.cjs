'use strict';
const test = require('node:test');
const assert = require('node:assert');
const F = require('../app/renderer/shared.cjs');

test('fmtCountdown matches handover format and never fabricates', () => {
  assert.strictEqual(F.fmtCountdown((2 * 60 + 14) * 60000), '2h 14m');
  assert.strictEqual(F.fmtCountdown(37 * 60000 + 5000), '37m 05s');
  assert.strictEqual(F.fmtCountdown(31 * 3600000 + 8 * 60000), '1d 7h');
  assert.strictEqual(F.fmtCountdown(0), 'now');
  assert.strictEqual(F.fmtCountdown(-5), 'now');
  assert.strictEqual(F.fmtCountdown(null), null);
  assert.strictEqual(F.fmtCountdown(NaN), null);
});

test('fmtUptime / fmtAgo format or return null', () => {
  assert.strictEqual(F.fmtUptime(41 * 86400 + 6 * 3600), '41d 06h');
  assert.strictEqual(F.fmtUptime(3 * 86400 + 12 * 3600), '3d 12h');
  assert.strictEqual(F.fmtUptime(null), null);
  assert.strictEqual(F.fmtAgo(12000), '12s ago');
  assert.strictEqual(F.fmtAgo(5 * 60000), '5m ago');
});

test('colorFor thresholds from the design', () => {
  assert.strictEqual(F.colorFor(10), 'var(--accent)');
  assert.strictEqual(F.colorFor(75), 'var(--warn)');
  assert.strictEqual(F.colorFor(90), 'var(--crit)');
  assert.strictEqual(F.colorFor(null), 'var(--mute)');
});

test('sparkPoints needs two real samples and stays inside the viewport', () => {
  assert.strictEqual(F.sparkPoints([]), '');
  assert.strictEqual(F.sparkPoints([{ cpu: 10 }]), '');
  const pts = F.sparkPoints(Array.from({ length: 24 }, (_, i) => ({ at: i, cpu: i * 4 })));
  const coords = pts.split(' ').map((p) => p.split(',').map(Number));
  assert.strictEqual(coords.length, 24);
  assert.ok(coords.every(([x, y]) => x >= 0 && x <= 240 && y >= 0 && y <= 56));
  // null cpu samples are dropped, not drawn as zero
  const withNull = F.sparkPoints([{ cpu: null }, { cpu: 50 }, { cpu: 60 }]);
  assert.strictEqual(withNull.split(' ').length, 2);
});

test('dashFor clamps and treats missing as empty gauge', () => {
  const c = 2 * Math.PI * 40;
  assert.strictEqual(F.dashFor(50, 40), `${(c / 2).toFixed(2)} ${c.toFixed(2)}`);
  assert.strictEqual(F.dashFor(null, 40), `0.00 ${c.toFixed(2)}`);
  assert.strictEqual(F.dashFor(140, 40), `${c.toFixed(2)} ${c.toFixed(2)}`);
});

test('primaryWindow prefers the flagged main bucket over a bigger reserve', () => {
  const { primary, extras } = F.primaryWindow([
    { label: 'gpt-reserve · weekly', used: 0, main: false },
    { label: 'Codex · weekly', used: 85, main: true },
  ]);
  assert.strictEqual(primary.label, 'Codex · weekly');
  assert.strictEqual(extras.length, 1);
  assert.deepStrictEqual(F.primaryWindow([]), { primary: null, extras: [] });
});

test('primaryWindow headlines the weekly quota over main/more-used short windows', () => {
  // Kimi: official weekly summary beats the flagged 5h window.
  const kimi = F.primaryWindow([
    { label: '5h', used: 95, main: true },
    { label: 'Kimi · weekly', used: 6, main: true },
  ]);
  assert.strictEqual(kimi.primary.label, 'Kimi · weekly');
  assert.strictEqual(kimi.extras[0].label, '5h');
  // Claude: "seven day" variants beat a main five-hour window.
  const claude = F.primaryWindow([
    { label: 'five hour', used: 91, main: true },
    { label: 'seven day', used: 40 },
  ]);
  assert.strictEqual(claude.primary.label, 'seven day');
  // Claude: the overall seven-day bucket headlines over model-specific
  // weekly sub-limits (sonnet, opus, fable), which stay visible as secondary details.
  const claudeModels = F.primaryWindow([
    { label: 'five hour', used: 91, main: true },
    { label: 'seven day sonnet', used: 96 },
    { label: 'seven day opus', used: 70 },
    { label: 'seven day fable', used: 80 },
    { label: 'seven day', used: 40 },
  ]);
  assert.strictEqual(claudeModels.primary.label, 'seven day');
  assert.deepStrictEqual(claudeModels.extras.map((w) => w.label), ['seven day sonnet', 'seven day fable', 'seven day opus', 'five hour']);
  // Monthly beats short 5h window when no weekly window is reported (e.g. Kimi).
  const kimiMonthly = F.primaryWindow([
    { label: '5h', used: 10 },
    { label: 'month_total', used: 3 },
  ]);
  assert.strictEqual(kimiMonthly.primary.label, 'month_total');
  // Codex: weekly main beats a hypothetical hotter short reserve.
  const codex = F.primaryWindow([
    { label: 'Codex · 5h', used: 88 },
    { label: 'Codex · weekly', used: 12, main: true },
  ]);
  assert.strictEqual(codex.primary.label, 'Codex · weekly');
  // No weekly reported (Grok website): truthful fallback, nothing invented.
  const grok = F.primaryWindow([{ label: 'Grok web', used: 40, main: true }]);
  assert.strictEqual(grok.primary.label, 'Grok web');
});

test('remaining math: 0 used -> 100 left, 100 used -> 0 left, missing stays null', () => {
  assert.strictEqual(F.remaining({ used: 0 }), 100);
  assert.strictEqual(F.remaining({ used: 100 }), 0);
  assert.strictEqual(F.remaining({ used: 23 }), 77);
  assert.strictEqual(F.remaining({ used: 140 }), 0); // clamped, never negative
  assert.strictEqual(F.remaining({ used: null }), null);
  assert.strictEqual(F.remaining(null), null);
});

test('remainingColor is scarcity-colored: green plenty, red little', () => {
  assert.strictEqual(F.remainingColor(100), 'var(--accent)');
  assert.strictEqual(F.remainingColor(26), 'var(--accent)');
  assert.strictEqual(F.remainingColor(25), 'var(--warn)');
  assert.strictEqual(F.remainingColor(11), 'var(--warn)');
  assert.strictEqual(F.remainingColor(10), 'var(--crit)');
  assert.strictEqual(F.remainingColor(0), 'var(--crit)');
  assert.strictEqual(F.remainingColor(null), 'var(--mute)');
});

test('boardStatus reflects worst truthful state', () => {
  assert.strictEqual(F.boardStatus([{ status: 'live' }, { status: 'live' }]), 'live');
  assert.strictEqual(F.boardStatus([{ status: 'live' }, { status: 'stale' }]), 'degraded');
  assert.strictEqual(F.boardStatus([{ status: 'offline' }, { status: 'offline' }]), 'offline');
});

test('sparkPoints draws the GPU series from the same history', () => {
  const h = [{ cpu: 10, gpu: 0 }, { cpu: 10, gpu: 100 }, { cpu: 10, gpu: null }];
  assert.strictEqual(F.sparkPoints(h, 240, 56, 'gpu'), '0.0,55.0 240.0,3.0'); // null sample skipped
  assert.strictEqual(F.sparkPoints([{ cpu: 1 }, { cpu: 2 }], 240, 56, 'gpu'), ''); // no GPU data, no line
});

test('secondaryBars promotes 5h window for all providers and Fable for Claude', () => {
  const claude = F.primaryWindow([
    { label: 'seven day', used: 64, main: true },
    { label: 'five hour', used: 20 },
    { label: 'seven day fable', used: 67 },
    { label: 'seven day sonnet', used: 40 },
  ]);
  const cSec = F.secondaryBars('Claude', claude.primary, claude.extras);
  assert.deepStrictEqual(cSec.bars.map((b) => [b.key, b.label, b.window.used]), [
    ['5h', '5h', 20],
    ['fable', 'Fable', 67],
  ]);
  assert.deepStrictEqual(cSec.remainingExtras.map((w) => w.label), ['seven day sonnet']);

  // Antigravity: picks the primary family's 5h window (Gemini · 5h), leaving 3p windows in extras.
  const ag = F.primaryWindow([
    { label: 'Gemini · weekly', used: 65, main: true },
    { label: 'Claude & GPT · weekly', used: 75 },
    { label: 'Claude & GPT · 5h', used: 50 },
    { label: 'Gemini · 5h', used: 3 },
  ]);
  const agSec = F.secondaryBars('Antigravity', ag.primary, ag.extras);
  assert.deepStrictEqual(agSec.bars.map((b) => [b.key, b.label, b.window.used]), [
    ['5h', 'Gemini · 5h', 3],
  ]);
  assert.deepStrictEqual(agSec.remainingExtras.map((w) => w.label), ['Claude & GPT · weekly', 'Claude & GPT · 5h']);

  // Weekly-only provider (e.g. Grok): no secondary bars.
  const grok = F.primaryWindow([{ label: 'Grok · weekly', used: 25, main: true }]);
  const gSec = F.secondaryBars('Grok', grok.primary, grok.extras);
  assert.deepStrictEqual(gSec.bars, []);
  assert.deepStrictEqual(gSec.remainingExtras, []);
});

test('machines sort below after 15 minutes unseen and grey out when unavailable', () => {
  const now = 1_766_000_000_000;
  const min = 60 * 1000;
  const machines = [
    { id: 'offline', status: 'offline', sampledAt: null },
    { id: 'live', status: 'live', sampledAt: now },
    { id: 'stale14', status: 'stale', sampledAt: now - 14 * min, lastSuccessAt: now - 14 * min },
    { id: 'stale15', status: 'stale', sampledAt: now - 15 * min, lastSuccessAt: now - 15 * min },
    { id: 'connecting', status: 'connecting', sampledAt: null },
    { id: 'unavail', status: 'unavailable', sampledAt: null },
  ];

  assert.strictEqual(F.isMachineUnavailable(machines[0], now), true);
  assert.strictEqual(F.isMachineUnavailable(machines[1], now), false);
  assert.strictEqual(F.isMachineUnavailable(machines[2], now), false);
  assert.strictEqual(F.isMachineUnavailable(machines[3], now), true);
  assert.strictEqual(F.isMachineUnavailable(machines[4], now), false);
  assert.strictEqual(F.isMachineUnavailable(machines[5], now), true);

  assert.strictEqual(F.isMachineGreyedOut(machines[0], now), true);
  assert.strictEqual(F.isMachineGreyedOut(machines[1], now), false);
  assert.strictEqual(F.isMachineGreyedOut(machines[2], now), false);
  assert.strictEqual(F.isMachineGreyedOut(machines[3], now), true);
  assert.strictEqual(F.isMachineGreyedOut(machines[4], now), false);
  assert.strictEqual(F.isMachineGreyedOut(machines[5], now), true);

  // Available/recent machines stay on top; offline/unavail/>=15m stale sort below.
  assert.deepStrictEqual(
    F.orderMachines(machines, [], now).map((m) => m.id),
    ['live', 'stale14', 'connecting', 'offline', 'stale15', 'unavail']
  );

  // Two minutes later, stale14 crosses 15 minutes and drops below active machines.
  assert.deepStrictEqual(
    F.orderMachines(machines, [], now + 2 * min).map((m) => m.id),
    ['live', 'connecting', 'offline', 'stale14', 'stale15', 'unavail']
  );
});

test('reorderMachineOrder moves items within their group and keeps unavailable below', () => {
  const now = 1_766_000_000_000;
  const machines = [
    { id: 'a', status: 'live', sampledAt: now },
    { id: 'b', status: 'offline', sampledAt: null },
    { id: 'c', status: 'live', sampledAt: now },
    { id: 'd', status: 'live', sampledAt: now },
    { id: 'e', status: 'offline', sampledAt: null },
  ];
  // Displayed initially: [a, c, d | b, e]
  const step1 = F.reorderMachineOrder(machines, [], 'd', 0, now);
  assert.deepStrictEqual(F.orderMachines(machines, step1, now).map((m) => m.id), ['d', 'a', 'c', 'b', 'e']);

  // Dragging available 'd' past the unavailable boundary clamps to end of available group.
  const step2 = F.reorderMachineOrder(machines, step1, 'd', 4, now);
  assert.deepStrictEqual(F.orderMachines(machines, step2, now).map((m) => m.id), ['a', 'c', 'd', 'b', 'e']);

  // Dragging unavailable 'e' above available machines clamps to top of unavailable group.
  const step3 = F.reorderMachineOrder(machines, step2, 'e', 0, now);
  assert.deepStrictEqual(F.orderMachines(machines, step3, now).map((m) => m.id), ['a', 'c', 'd', 'e', 'b']);

  // When 'e' comes back online it keeps its remembered custom slot among active machines.
  const recovered = machines.map((m) => (m.id === 'e' ? { ...m, status: 'live', sampledAt: now } : m));
  assert.deepStrictEqual(F.orderMachines(recovered, step3, now).map((m) => m.id), ['a', 'e', 'c', 'd', 'b']);
});
