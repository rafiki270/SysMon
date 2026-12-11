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
