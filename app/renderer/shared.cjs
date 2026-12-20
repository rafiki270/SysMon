// Pure display helpers shared by the renderer and the unit tests.
// No DOM, no Electron — safe to require from node:test.
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.SysmonFmt = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const clamp = (v, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, v));

  // Threshold colors from the handover design.
  function colorFor(v) {
    if (v == null || !Number.isFinite(v)) return 'var(--mute)';
    if (v >= 90) return 'var(--crit)';
    if (v >= 75) return 'var(--warn)';
    return 'var(--accent)';
  }

  // Quota cards headline remaining quota, so scarcity colors invert the
  // utilization thresholds: plenty left stays green, little left goes red.
  function remainingColor(left) {
    if (left == null || !Number.isFinite(left)) return 'var(--mute)';
    if (left <= 10) return 'var(--crit)';
    if (left <= 25) return 'var(--warn)';
    return 'var(--accent)';
  }

  // Percent remaining for a quota window; missing usage stays missing.
  function remaining(w) {
    return w && Number.isFinite(w.used) ? clamp(100 - w.used) : null;
  }

  // Countdown like the handover: "2h 14m", "37m 05s", "5d 2h", "now".
  function fmtCountdown(ms) {
    if (ms == null || !Number.isFinite(ms)) return null;
    if (ms <= 0) return 'now';
    const m = Math.floor(ms / 60000), h = Math.floor(m / 60), d = Math.floor(h / 24);
    if (d > 0) return `${d}d ${h % 24}h`;
    if (h > 0) return `${h}h ${String(m % 60).padStart(2, '0')}m`;
    return `${m}m ${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}s`;
  }

  function fmtUptime(seconds) {
    if (seconds == null || !Number.isFinite(seconds)) return null;
    const m = Math.floor(seconds / 60), h = Math.floor(m / 60), d = Math.floor(h / 24);
    if (d > 0) return `${d}d ${String(h % 24).padStart(2, '0')}h`;
    if (h > 0) return `${h}h ${String(m % 60).padStart(2, '0')}m`;
    return `${m}m`;
  }

  function fmtAgo(ms) {
    if (ms == null || !Number.isFinite(ms) || ms < 0) return null;
    const s = Math.floor(ms / 1000);
    if (s < 60) return `${s}s ago`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ago`;
    return `${Math.floor(m / 60)}h ago`;
  }

  function fmtGB(v) {
    if (v == null || !Number.isFinite(v)) return null;
    return v >= 100 ? String(Math.round(v)) : v.toFixed(1);
  }

  // SVG polyline points for a 60s history, handover geometry (240x56 viewport).
  function sparkPoints(history, width = 240, height = 56, key = 'cpu') {
    const vals = (history || []).map((x) => x[key]).filter((v) => Number.isFinite(v));
    if (vals.length < 2) return '';
    const n = vals.length;
    return vals.map((v, i) => `${((i / (n - 1)) * width).toFixed(1)},${(height - 1 - (clamp(v) / 100) * (height - 4)).toFixed(1)}`).join(' ');
  }

  // stroke-dasharray for a radial gauge of radius r.
  function dashFor(percent, r) {
    const c = 2 * Math.PI * r;
    const p = percent == null || !Number.isFinite(percent) ? 0 : clamp(percent);
    return `${(p / 100 * c).toFixed(2)} ${c.toFixed(2)}`;
  }

  function pct(v) {
    return v == null || !Number.isFinite(v) ? null : Math.round(v);
  }

  // Overall board health for the header indicator.
  function boardStatus(machines) {
    const s = (machines || []).map((m) => m.status);
    if (s.length && s.every((x) => x === 'live')) return 'live';
    if (s.some((x) => x === 'live' || x === 'stale')) return 'degraded';
    return 'offline';
  }

  // Weekly-shaped windows as named by the providers: Codex "· weekly",
  // Kimi "· weekly"/compat "7d", Claude "seven day" (and its *_sonnet etc.
  // variants). Label-based, so renamed buckets are still recognized.
  function isWeeklyWindow(label) {
    return /weekly|seven[\s_-]?day|\b7\s?d\b/i.test(String(label || ''));
  }

  // Among weekly windows the provider's overall bucket headlines; model-
  // specific weekly sub-limits ("seven day sonnet", "… opus", "… fable") are
  // extras. Monthly buckets (e.g. Kimi month_total) outrank short 5h windows
  // when no weekly bucket is reported.
  function weeklyTier(w) {
    const label = String(w.label || '');
    if (isWeeklyWindow(label)) return /sonnet|opus|haiku|fable/i.test(label) ? 2 : 3;
    if (/month/i.test(label)) return 1;
    return 0;
  }

  // Pick the primary window: the weekly quota always headlines; shorter
  // provider windows (5h etc.) stay secondary even when flagged main or
  // more consumed. Ties fall back to the main flag, then most used.
  function primaryWindow(windows) {
    const list = (windows || []).filter((w) => Number.isFinite(w.used));
    if (!list.length) return { primary: null, extras: [] };
    const sorted = list.slice().sort((a, b) => weeklyTier(b) - weeklyTier(a) || (b.main ? 1 : 0) - (a.main ? 1 : 0) || b.used - a.used);
    return { primary: sorted[0], extras: sorted.slice(1) };
  }

  function isFiveHourWindow(label) {
    return /\b5\s?h\b|five[\s_-]?hour/i.test(String(label || ''));
  }

  function isFableWindow(label) {
    return /\bfable\b/i.test(String(label || ''));
  }

  // Promote secondary bars on the AI accounts screen:
  //  - Any provider with a 5-hour window gets a dedicated 5h bar (preferring
  //    the same model family as the primary window when several exist).
  //  - Claude additionally promotes its Fable weekly window to its own bar.
  // Remaining windows stay in `remainingExtras` without duplication.
  function secondaryBars(vendor, primary, extras) {
    const list = Array.isArray(extras) ? extras : [];
    const bars = [];
    const used = new Set();
    const primaryFamily = primary && String(primary.label || '').includes('·')
      ? String(primary.label).split('·')[0].trim().toLowerCase()
      : null;

    const fiveHourCandidates = list.filter((w) => isFiveHourWindow(w.label));
    if (fiveHourCandidates.length) {
      const chosen = (primaryFamily && fiveHourCandidates.find((w) => String(w.label || '').toLowerCase().startsWith(primaryFamily))) || fiveHourCandidates[0];
      used.add(chosen);
      const label = primaryFamily && String(chosen.label || '').toLowerCase().startsWith(primaryFamily)
        ? `${String(primary.label).split('·')[0].trim()} · 5h`
        : '5h';
      bars.push({ key: '5h', label, window: chosen });
    }

    if (String(vendor || '').toLowerCase() === 'claude') {
      const fable = list.find((w) => !used.has(w) && isFableWindow(w.label));
      if (fable) {
        used.add(fable);
        bars.push({ key: 'fable', label: 'Fable', window: fable });
      }
    }

    const remainingExtras = list.filter((w) => !used.has(w));
    return { bars, remainingExtras };
  }

  const UNAVAILABLE_SORT_MS = 15 * 60 * 1000;

  function machineLastSeen(m) {
    if (!m || typeof m !== 'object') return null;
    if (Number.isFinite(m.lastSuccessAt)) return m.lastSuccessAt;
    if (Number.isFinite(m.sampledAt)) return m.sampledAt;
    return null;
  }

  // Machines unseen for 15+ minutes (or offline/unavailable never seen) always
  // sort below available machines. Brief stale readings (<15m) and connecting
  // probes keep their position.
  function isMachineUnavailable(m, now = Date.now()) {
    if (!m) return false;
    if (m.status === 'live' || m.status === 'connecting') return false;
    const lastSeen = machineLastSeen(m);
    if (lastSeen == null) return m.status === 'offline' || m.status === 'unavailable';
    return now - lastSeen >= UNAVAILABLE_SORT_MS;
  }

  // Visually grey out offline/unavailable machines and any machine unseen for
  // 15+ minutes.
  function isMachineGreyedOut(m, now = Date.now()) {
    if (!m) return false;
    return m.status === 'offline' || m.status === 'unavailable' || isMachineUnavailable(m, now);
  }

  function canonicalMachineOrder(machines, customOrder) {
    const ids = (machines || []).map((m) => m && m.id).filter(Boolean);
    const known = new Set(ids);
    const ordered = [];
    const seen = new Set();
    for (const id of Array.isArray(customOrder) ? customOrder : []) {
      if (known.has(id) && !seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
    for (const id of ids) {
      if (!seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
    return ordered;
  }

  function orderMachines(machines, customOrder, now = Date.now()) {
    const list = Array.isArray(machines) ? machines : [];
    const rank = new Map(canonicalMachineOrder(list, customOrder).map((id, i) => [id, i]));
    return list.slice().sort((a, b) =>
      Number(isMachineUnavailable(a, now)) - Number(isMachineUnavailable(b, now)) ||
      (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0)
    );
  }

  function reorderMachineOrder(machines, customOrder, movedId, targetDisplayIndex, now = Date.now()) {
    const list = Array.isArray(machines) ? machines : [];
    const canonical = canonicalMachineOrder(list, customOrder);
    const displayed = orderMachines(list, canonical, now);
    const moved = displayed.find((m) => m.id === movedId);
    if (!moved) return canonical;
    const bucket = isMachineUnavailable(moved, now);
    const groupIds = displayed.filter((m) => isMachineUnavailable(m, now) === bucket).map((m) => m.id);
    const groupOffset = bucket ? displayed.length - groupIds.length : 0;
    const fromInGroup = groupIds.indexOf(movedId);
    if (fromInGroup === -1 || groupIds.length < 2) return canonical;
    const clampedTarget = clamp(Math.round(targetDisplayIndex) - groupOffset, 0, groupIds.length - 1);
    if (clampedTarget === fromInGroup) return canonical;
    const nextGroup = groupIds.slice();
    const [item] = nextGroup.splice(fromInGroup, 1);
    nextGroup.splice(clampedTarget, 0, item);
    const groupSet = new Set(groupIds);
    let cursor = 0;
    return canonical.map((id) => (groupSet.has(id) ? nextGroup[cursor++] : id));
  }

  return {
    clamp,
    colorFor,
    remainingColor,
    remaining,
    fmtCountdown,
    fmtUptime,
    fmtAgo,
    fmtGB,
    sparkPoints,
    dashFor,
    pct,
    boardStatus,
    isWeeklyWindow,
    weeklyTier,
    primaryWindow,
    isFiveHourWindow,
    isFableWindow,
    secondaryBars,
    UNAVAILABLE_SORT_MS,
    machineLastSeen,
    isMachineUnavailable,
    isMachineGreyedOut,
    canonicalMachineOrder,
    orderMachines,
    reorderMachineOrder,
  };
});
