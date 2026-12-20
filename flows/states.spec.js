'use strict';
// Truthful state handling: stale keeps last values, auth/offline are explicit,
// unknown resets are "unknown", countdowns tick locally, remote strings never
// become DOM/HTML, and no Git/CI panel exists.
const { test, expect } = require('@playwright/test');
const { launch, baseFixture } = require('./helpers.cjs');

test('stale machine keeps last valid reading with elapsed-time badge', async () => {
  const fixture = baseFixture();
  fixture.frames = [{ after: 600, patch: { machines: [{ id: 'dictator', status: 'stale' }] } }];
  const { app, page, errors } = await launch(fixture);
  try {
    const row = page.locator('[data-m="dictator"]').first();
    await expect(row).toContainText(/stale/i, { timeout: 5000 });
    await expect(row).toContainText('21');
    await expect(row.locator('[data-f="badge"]')).toContainText(/stale .+ ago/);
    expect(errors).toEqual([]);
  } finally {
    await app.close();
  }
});

test('reset countdown ticks down locally every second on the AI screen', async () => {
  const fixture = baseFixture();
  const kimi = fixture.initial.accounts.find((a) => a.id === 'dictator-Kimi');
  kimi.windows[0].resetAt = Date.now() + 95000;
  const { app, page, errors } = await launch(fixture);
  try {
    await page.click('[data-testid="layout-accounts"]');
    const reset = page.locator('[data-a="dictator-Kimi"] [data-f="reset"]').first();
    await expect(reset).toContainText(/1m \d{2}s/);
    const before = await reset.textContent();
    await page.waitForTimeout(2200);
    const after = await reset.textContent();
    expect(after).toMatch(/1m \d{2}s/);
    expect(after).not.toBe(before);
    expect(errors).toEqual([]);
  } finally {
    await app.close();
  }
});

test('missing reset time renders unknown, never a guessed time', async () => {
  const fixture = baseFixture();
  const codex = fixture.initial.accounts.find((a) => a.id === 'dictator-Codex');
  codex.windows[0].resetAt = null;
  const { app, page, errors } = await launch(fixture);
  try {
    await page.click('[data-testid="layout-accounts"]');
    await expect(page.locator('[data-a="dictator-Codex"] [data-f="reset"]').first()).toHaveText('unknown');
    expect(errors).toEqual([]);
  } finally {
    await app.close();
  }
});

test('hostile strings from providers are inert text, never markup', async () => {
  const fixture = baseFixture();
  const payload = '<img src=x onerror="window.__pwned=1"> not markup';
  fixture.initial.accounts.find((a) => a.id === 'minis-Claude').message = payload;
  const { app, page, errors } = await launch(fixture);
  try {
    await page.click('[data-testid="layout-accounts"]');
    const msg = page.locator('[data-a="minis-Claude"] [data-f="msg"]').first();
    await expect(msg).toContainText(payload);
    expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
    expect(await msg.locator('img').count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await app.close();
  }
});

test('board header reflects degraded state and git/CI panel is removed', async () => {
  const { app, page, errors } = await launch(baseFixture());
  try {
    await expect(page.locator('[data-f="dotLabel"]').first()).toHaveText('degraded');
    await expect(page.locator('[data-f="hostsCount"]')).toHaveText('10 hosts');
    await expect(page.locator('[data-f="accountsCount"]')).toHaveText('9 accounts');
    await expect(page.locator('[data-testid="ci-panel"]')).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await app.close();
  }
});

test('unavailable and >15m stale machines grey out and sort below active machines', async () => {
  const now = Date.now();
  const fixture = baseFixture(now);
  const minis = fixture.initial.machines.find((m) => m.id === 'minis');
  minis.status = 'stale';
  minis.sampledAt = now - 5 * 60 * 1000;
  minis.lastSuccessAt = now - 5 * 60 * 1000;
  const maxis = fixture.initial.machines.find((m) => m.id === 'maxis');
  maxis.status = 'stale';
  maxis.sampledAt = now - 16 * 60 * 1000;
  maxis.lastSuccessAt = now - 16 * 60 * 1000;

  const { app, page, errors } = await launch(fixture);
  try {
    await page.setViewportSize({ width: 1920, height: 720 });
    for (const layout of ['radial', 'bars', 'numerals']) {
      await page.click(`[data-testid="layout-${layout}"]`);
      const order = await page.locator('[data-m]').evaluateAll((els) => els.map((e) => e.dataset.m));
      // Brief stale (minis, 5m) stays in the active group; offline (umac, liberator, rog)
      // and >=15m stale (maxis) sort below all active machines.
      expect(order).toEqual([
        'minis', 'dictator', 'build1', 'staging', 'server1', 'server2',
        'umac', 'maxis', 'liberator', 'rog',
      ]);
      await expect(page.locator('[data-m="minis"]')).toHaveClass(/dimmed/);
      await expect(page.locator('[data-m="minis"]')).not.toHaveClass(/unavailable/);
      for (const id of ['umac', 'maxis', 'liberator', 'rog']) {
        await expect(page.locator(`[data-m="${id}"]`)).toHaveClass(/unavailable/);
      }
      await expect(page.locator('[data-m="dictator"]')).not.toHaveClass(/unavailable/);
    }
    expect(errors).toEqual([]);
  } finally {
    await app.close();
  }
});

test('desktop drag-and-drop reorders machines, keeps unavailable below, and persists across restart', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sysmon-reorder-'));

  const first = await launch(baseFixture(), { userdata: dir });
  try {
    await first.page.setViewportSize({ width: 1920, height: 720 });
    // Initial: active [minis, dictator, maxis, build1, staging, server1, server2], offline [umac, liberator, rog]
    await first.page.locator('[data-m="server1"]').dragTo(first.page.locator('[data-m="minis"]'));
    const afterDrag = await first.page.locator('[data-m]').evaluateAll((els) => els.map((e) => e.dataset.m));
    expect(afterDrag).toEqual([
      'server1', 'minis', 'dictator', 'maxis', 'build1', 'staging', 'server2',
      'umac', 'liberator', 'rog',
    ]);

    // Dragging an offline machine onto an active machine keeps it below active machines (top of offline group).
    await first.page.locator('[data-m="rog"]').dragTo(first.page.locator('[data-m="server1"]'));
    const afterBoundary = await first.page.locator('[data-m]').evaluateAll((els) => els.map((e) => e.dataset.m));
    expect(afterBoundary).toEqual([
      'server1', 'minis', 'dictator', 'maxis', 'build1', 'staging', 'server2',
      'rog', 'umac', 'liberator',
    ]);

    // Custom order applies across 1b and 1c too.
    await first.page.click('[data-testid="layout-bars"]');
    expect(await first.page.locator('[data-m]').evaluateAll((els) => els.map((e) => e.dataset.m))).toEqual(afterBoundary);
    await first.page.click('[data-testid="layout-numerals"]');
    expect(await first.page.locator('[data-m]').evaluateAll((els) => els.map((e) => e.dataset.m))).toEqual(afterBoundary);
    expect(first.errors).toEqual([]);
  } finally {
    await first.app.close();
  }

  // Order persists across app restart.
  const second = await launch(baseFixture(), { userdata: dir });
  try {
    const persisted = await second.page.locator('[data-m]').evaluateAll((els) => els.map((e) => e.dataset.m));
    expect(persisted).toEqual([
      'server1', 'minis', 'dictator', 'maxis', 'build1', 'staging', 'server2',
      'rog', 'umac', 'liberator',
    ]);
    expect(second.errors).toEqual([]);
  } finally {
    await second.app.close();
  }
});
