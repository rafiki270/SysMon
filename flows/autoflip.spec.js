'use strict';
// Auto-flip rotation and Settings screen flows:
//  - Default flip speed is 5s.
//  - Flips between the user's chosen performance screen (1a, 1b, or 1c) and AI usage.
//  - Pauses automatically while hovering over the screen and while on Settings.
//  - Settings screen persists flip speed and preferred performance layout across restarts.
const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch, baseFixture } = require('./helpers.cjs');

test('settings screen configures flip interval and persists across restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sysmon-flip-'));
  const first = await launch(baseFixture(), { userdata: dir });
  try {
    await first.page.setViewportSize({ width: 1920, height: 720 });
    const initial = await first.page.evaluate(() => window.sysmon.settings());
    expect(initial.flipSeconds).toBe(5);
    expect(initial.machineLayout).toBe('radial');

    await first.page.click('[data-testid="layout-settings"]');
    await expect(first.page.locator('#board')).toHaveClass(/lay-settings/);
    await expect(first.page.locator('[data-m]')).toHaveCount(0);
    await expect(first.page.locator('[data-a]')).toHaveCount(0);
    await expect(first.page.locator('[data-testid="flip-preset-5"]')).toHaveClass(/active/);

    // Switch preset to 15s and preferred performance layout to 1c (numerals)
    await first.page.click('[data-testid="flip-preset-15"]');
    await expect(first.page.locator('[data-testid="flip-preset-15"]')).toHaveClass(/active/);
    await first.page.click('[data-testid="pref-layout-numerals"]');
    await expect(first.page.locator('[data-testid="pref-layout-numerals"]')).toHaveClass(/active/);

    // Custom input
    await first.page.fill('[data-testid="flip-input"]', '12');
    await first.page.click('[data-testid="flip-apply"]');
    await expect(first.page.locator('[data-f="flipSummary"]')).toContainText('every 12s');
    expect(first.errors).toEqual([]);
  } finally {
    await first.app.close();
  }

  const second = await launch(baseFixture(), { userdata: dir });
  try {
    const saved = await second.page.evaluate(() => window.sysmon.settings());
    expect(saved.flipSeconds).toBe(12);
    expect(saved.machineLayout).toBe('numerals');
    expect(second.errors).toEqual([]);
  } finally {
    await second.app.close();
  }
});

test('auto-flip alternates between AI usage and remembered performance layout (1b), pauses on hover and on settings', async () => {
  const { app, page, errors } = await launch(baseFixture());
  try {
    await page.setViewportSize({ width: 1920, height: 720 });
    // Choose 1b (bars) as our performance layout, and set flip speed to 1s via Settings.
    await page.click('[data-testid="layout-bars"]');
    await expect(page.locator('#board')).toHaveClass(/lay-bars/);
    await page.click('[data-testid="layout-settings"]');
    await page.fill('[data-testid="flip-input"]', '1');
    await page.click('[data-testid="flip-apply"]');

    // Staying on Settings must never auto-flip away.
    await page.evaluate(() => document.documentElement.dispatchEvent(new MouseEvent('mouseleave')));
    await page.waitForTimeout(1500);
    await expect(page.locator('#board')).toHaveClass(/lay-settings/);

    // Return to board (1b bars), ensure pointer is NOT hovering, and watch it flip 1b -> AI -> 1b.
    await page.click('[data-testid="settings-back"]');
    await expect(page.locator('#board')).toHaveClass(/lay-bars/);
    await page.evaluate(() => document.documentElement.dispatchEvent(new MouseEvent('mouseleave')));

    await expect(page.locator('#board')).toHaveClass(/lay-accounts/, { timeout: 3000 });
    await expect(page.locator('#board')).toHaveClass(/lay-bars/, { timeout: 3000 });

    // Hovering over the screen pauses auto-flip.
    await page.evaluate(() => document.documentElement.dispatchEvent(new MouseEvent('mouseenter')));
    await page.waitForTimeout(1600);
    await expect(page.locator('#board')).toHaveClass(/lay-bars/);

    // Leaving the screen resumes auto-flip.
    await page.evaluate(() => document.documentElement.dispatchEvent(new MouseEvent('mouseleave')));
    await expect(page.locator('#board')).toHaveClass(/lay-accounts/, { timeout: 3000 });

    // Setting flip to OFF (0) stops rotation completely.
    await page.click('[data-testid="layout-settings"]');
    await page.click('[data-testid="flip-preset-0"]');
    await page.click('[data-testid="settings-back"]');
    await page.evaluate(() => document.documentElement.dispatchEvent(new MouseEvent('mouseleave')));
    await page.waitForTimeout(1500);
    await expect(page.locator('#board')).toHaveClass(/lay-bars/);
    expect(errors).toEqual([]);
  } finally {
    await app.close();
  }
});
