'use strict';
const { test, expect } = require('@playwright/test');
const { launch, baseFixture } = require('./helpers.cjs');

test('all Font Awesome icons load across machine screens and the AI accounts screen', async () => {
  const fixture = baseFixture();
  fixture.initial.machines.find(m => m.id === 'build1').distro = 'debian';
  const { app, page, errors } = await launch(fixture);
  try {
    await page.setViewportSize({ width: 1920, height: 720 });
    for (const layout of ['radial', 'bars', 'numerals']) {
      await page.getByTestId(`layout-${layout}`).click();
      await expect(page.locator('.computer-icon')).toHaveCount(10);
      await expect(page.getByTestId('machine-build1').locator('.computer-icon')).toHaveAttribute('data-icon', 'linux');
      await expect(page.getByTestId('machine-umac').locator('.computer-icon')).toHaveAttribute('data-icon', 'ubuntu');
      if (layout !== 'numerals') await expect(page.getByTestId('machine-minis').locator('.core-count')).toHaveText('16');
      await expect(page.locator('.provider-icon')).toHaveCount(0);
      await expect.poll(() => page.locator('.fa-icon').evaluateAll(images => images.every(i => i.complete && i.naturalWidth > 0))).toBe(true);
    }
    await page.getByTestId('layout-accounts').click();
    await expect(page.locator('.computer-icon')).toHaveCount(0);
    await expect(page.locator('.provider-icon')).toHaveCount(9);
    await expect.poll(() => page.locator('.fa-icon').evaluateAll(images => images.every(i => i.complete && i.naturalWidth > 0))).toBe(true);
    const offsets = await page.locator('.gauge-logo').evaluateAll(logos => logos.map(l => {
      const g = l.parentElement.getBoundingClientRect(), i = l.querySelector('img').getBoundingClientRect();
      return Math.abs(g.x + g.width / 2 - i.x - i.width / 2) + Math.abs(g.y + g.height / 2 - i.y - i.height / 2);
    }));
    expect(offsets.every(v => v < 1.5)).toBe(true);
    expect(errors).toEqual([]);
  } finally { await app.close(); }
});
