'use strict';
// Every layout must boot without renderer exceptions:
//  - Machine layouts (1a radial, 1b bars, 1c numerals): 8 machines, 0 accounts, 0 CI panel.
//  - AI screen (accounts): 9 AI accounts, 0 machines, 0 CI panel.
//  - All content fits within 1920x720, 1920x1080, and 1366x768.
const { test, expect } = require('@playwright/test');
const { launch, baseFixture } = require('./helpers.cjs');

const RESOLUTIONS = [
  { width: 1920, height: 720 },
  { width: 1920, height: 1080 },
  { width: 1366, height: 768 },
];
const MACHINE_LAYOUTS = ['radial', 'bars', 'numerals'];

async function expectMachineScreen(page) {
  await expect(page.locator('[data-m]')).toHaveCount(10);
  await expect(page.locator('[data-a]')).toHaveCount(0);
  await expect(page.locator('.ci')).toHaveCount(0);
  for (const [id, label, iconName] of [
    ['minis', 'MINIS', 'windows'],
    ['maxis', 'MAXIS', 'windows'],
    ['rog', 'ROG ALLY', 'windows'],
    ['dictator', 'DICTATOR', 'apple'],
    ['liberator', 'LIBERATOR', 'apple'],
    ['umac', 'UMAC', 'ubuntu'],
    ['build1', 'BUILD1', 'ubuntu'],
    ['staging', 'STAGING', 'ubuntu'],
    ['server1', 'SERVER1', 'ubuntu'],
    ['server2', 'SERVER2', 'ubuntu'],
  ]) {
    await expect(page.locator(`[data-m="${id}"] .os`).first()).toHaveText(label);
    await expect(page.locator(`[data-m="${id}"] .computer-icon`).first()).toHaveAttribute('data-icon', iconName);
  }
  await expect(page.locator('[data-m="build1"] .host').first()).toContainText('build1.unlikeotherai.com');
  await expect(page.locator('[data-m="staging"] .host').first()).toContainText('unlikeotherai.com');
  await expect(page.locator('[data-m="liberator"]').first()).toContainText('offline');
  await expect(page.locator('[data-m="rog"]').first()).toContainText('offline');
  const cpuText = await page.locator('[data-m="minis"]').first().textContent();
  expect(cpuText).toMatch(/74/);
}

async function expectAccountsScreen(page) {
  await expect(page.locator('[data-a]')).toHaveCount(9);
  await expect(page.locator('[data-m]')).toHaveCount(0);
  await expect(page.locator('.ci')).toHaveCount(0);
  await expect(page.locator('[data-a="dictator-Antigravity"] .vendor')).toContainText('Antigravity');
  await expect(page.locator('[data-a="dictator-Grok"] .vendor')).toContainText('Grok');
  await expect(page.locator('[data-a="dictator-Kimi"] .vendor')).toContainText('Kimi Code');
  await expect(page.locator('[data-a="dictator-GLM"] .vendor')).toContainText('Claude (GLM)');
  await expect(page.locator('[data-a="dictator-Muse"] .vendor')).toContainText('Muse Code');
  await expect(page.locator('[data-a]').last()).toHaveAttribute('data-a', 'minis-Claude');
}

async function expectGpu(page, layout) {
  const gpu = { minis: 12, dictator: 68, maxis: 38 };
  for (const [id, v] of Object.entries(gpu)) {
    const row = page.locator(`[data-m="${id}"]`).first();
    if (layout === 'radial') {
      await expect(row.locator('.gauge')).toHaveCount(2);
      await expect(row.locator('[data-f="gpuGaugeN"]')).toHaveText(String(v));
      expect(parseFloat((await row.locator('[data-f="gpuArc"]').getAttribute('stroke-dasharray')).split(' ')[0])).toBeGreaterThan(0);
    } else {
      await expect(row.locator('[data-f="gpuN"]')).toHaveText(`${v}%`);
    }
    if (layout === 'bars') {
      const bars = await row.locator('.bar').evaluateAll((els) => els.map((e) => ({ top: e.getBoundingClientRect().top, fill: e.firstElementChild.style.width })));
      expect(bars.length).toBe(2);
      expect(bars[1].top).toBeGreaterThan(bars[0].top);
      expect(bars[1].fill).toBe(`${v}%`);
    }
    if (layout === 'numerals') {
      expect((await row.locator('[data-f="gpuSpark"]').getAttribute('points')).split(' ').length).toBeGreaterThan(2);
      const sizes = await row.evaluate((r) => ['gpuN', 'cpuN'].map((k) => parseFloat(getComputedStyle(r.querySelector(`[data-f="${k}"]`)).fontSize)));
      expect(sizes[0]).toBeLessThan(sizes[1]);
    }
  }
  const umac = page.locator('[data-m="umac"]').first();
  await expect(umac.locator(layout === 'radial' ? '[data-f="gpuGaugeN"]' : '[data-f="gpuN"]')).toHaveText('—');
  const maxisMem = page.locator('[data-m="maxis"] .mstat').first();
  await expect(maxisMem.locator('[data-f="vramPct"]')).toHaveText('VRAM 85%');
  await expect(maxisMem.locator('[data-f="vramGB"]')).toHaveText('20.3 / 24.0 GB');
  const order = await maxisMem.evaluate((d) => [d.querySelector('[data-f="memSub"]').getBoundingClientRect().bottom, d.querySelector('[data-f="vramPct"]').getBoundingClientRect().top]);
  expect(order[1]).toBeGreaterThanOrEqual(order[0] - 1);
  for (const id of ['minis', 'dictator', 'umac', 'build1']) await expect(page.locator(`[data-m="${id}"] [data-f="vramPct"]`).first()).toHaveText('');
}

async function expectWithinViewport(page, width, height) {
  const offenders = await page.evaluate(([w, h]) => {
    const bad = [];
    const sels = ['.hdr', '.switch', '.clock', '[data-m]', '[data-a]', '[data-f="reset"]'];
    for (const sel of sels) {
      for (const e of document.querySelectorAll(sel)) {
        const r = e.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        if (r.left < -1 || r.top < -1 || r.right > w + 1 || r.bottom > h + 1) {
          bad.push(`${sel} "${(e.textContent || '').trim().slice(0, 24)}" ${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`);
        }
      }
    }
    for (const e of document.querySelectorAll('#board > *')) {
      if (e.scrollWidth > e.clientWidth + 2) bad.push(`scroll-clip ${e.className} ${e.scrollWidth}>${e.clientWidth}`);
    }
    return bad;
  }, [width, height]);
  expect(offenders).toEqual([]);
}

for (const res of RESOLUTIONS) {
  test(`all four screens render cleanly within ${res.width}x${res.height}`, async () => {
    const { app, page, errors } = await launch(baseFixture());
    try {
      await page.setViewportSize(res);
      for (const layout of MACHINE_LAYOUTS) {
        await page.click(`[data-testid="layout-${layout}"]`);
        await expect(page.locator('#board')).toHaveClass(new RegExp(`lay-${layout}`));
        await expectMachineScreen(page);
        await expectGpu(page, layout);
        await expectWithinViewport(page, res.width, res.height);
        const sw = await page.locator('.switch').first().boundingBox();
        expect(sw.x + sw.width).toBeLessThanOrEqual(res.width);
        await expect(page.locator('.clock').first()).toContainText(/\d{2}:\d{2}:\d{2}/);
      }
      await page.click('[data-testid="layout-accounts"]');
      await expect(page.locator('#board')).toHaveClass(/lay-accounts/);
      await expectAccountsScreen(page);
      await expectWithinViewport(page, res.width, res.height);
      expect(errors).toEqual([]);
    } finally {
      await app.close();
    }
  });
}

test('no fake zeros: unavailable values render as em-dash, real zero stays 0', async () => {
  const { app, page, errors } = await launch(baseFixture());
  try {
    await expect(page.locator('[data-m="umac"]').first()).toContainText('offline');
    await expect(page.locator('[data-m="liberator"]').first()).toContainText('offline');
    await expect(page.locator('[data-m="rog"]').first()).toContainText('offline');
    await page.click('[data-testid="layout-accounts"]');
    const minis = page.locator('[data-a="minis-Codex"]').first();
    await expect(minis.locator('[data-f="usedN"]')).toHaveText('0% left');
    await expect(minis).toContainText('gpt-reserve · weekly 100% left');
    const claude = page.locator('[data-a="minis-Claude"]').first();
    await expect(claude).toContainText('—');
    await expect(claude).not.toContainText('% left');
    const muse = page.locator('[data-a="dictator-Muse"]').first();
    await expect(muse).toContainText('No active subscription');
    await expect(muse).not.toContainText('% left');
    expect(errors).toEqual([]);
  } finally {
    await app.close();
  }
});
