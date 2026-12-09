'use strict';
// Weekly quota headlines every subscription card on the AI screen as percent
// remaining ("% left"): bars/gauges fill with what is left and are
// scarcity-colored (green plenty, red little), while machine screens keep
// utilization colors. Raw `used` values stay untouched in state for MCP.
const { test, expect } = require('@playwright/test');
const { launch, baseFixture } = require('./helpers.cjs');

const GREEN = 'rgb(63, 196, 138)', RED = 'rgb(224, 90, 79)', AMBER = 'rgb(232, 168, 56)';

test('weekly quota headlines with % left on the AI accounts screen', async () => {
  const { app, page, errors } = await launch(baseFixture());
  try {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.click('[data-testid="layout-accounts"]');
    await expect(page.locator('#board')).toHaveClass(/lay-accounts/);

    const kimi = page.locator('[data-a="dictator-Kimi"]').first();
    await expect(kimi.locator('[data-f="usedN"]')).toHaveText('94% left');
    await expect(kimi.locator('[data-testid="sub-bar-dictator-Kimi-5h"]')).toContainText('77% left');

    const claude = page.locator('[data-a="dictator-Claude"]').first();
    await expect(claude.locator('[data-f="usedN"]')).toHaveText('88% left');
    await expect(claude.locator('[data-testid="sub-bar-dictator-Claude-5h"]')).toContainText('9% left');
    await expect(claude.locator('[data-testid="sub-bar-dictator-Claude-fable"]')).toContainText('33% left');
    await expect(claude).toContainText('seven day sonnet 45% left');

    const codex = page.locator('[data-a="minis-Codex"]').first();
    await expect(codex.locator('[data-f="usedN"]')).toHaveText('0% left');
    await expect(codex.locator('.sub-bar')).toHaveCount(0);
    await expect(codex).toContainText('gpt-reserve · weekly 100% left');

    const ag = page.locator('[data-a="dictator-Antigravity"]').first();
    await expect(ag.locator('[data-f="usedN"]')).toHaveText('35% left');
    await expect(ag.locator('[data-testid="sub-bar-dictator-Antigravity-5h"]')).toContainText('96% left');
    await expect(ag).toContainText('Claude & GPT · weekly 27% left');

    const grok = page.locator('[data-a="dictator-Grok"]').first();
    await expect(grok.locator('[data-f="usedN"]')).toHaveText('75% left');
    await expect(grok.locator('.sub-bar')).toHaveCount(0);

    const glm = page.locator('[data-a="dictator-GLM"]').first();
    await expect(glm.locator('[data-f="usedN"]')).toHaveText('44% left');
    await expect(glm.locator('[data-testid="sub-bar-dictator-GLM-5h"]')).toContainText('100% left');

    expect(errors).toEqual([]);
  } finally {
    await app.close();
  }
});

test('bars and gauges represent remaining with scarcity colors; machines keep utilization colors', async () => {
  const { app, page, errors } = await launch(baseFixture());
  try {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.click('[data-testid="layout-bars"]');
    const readBar = (sel) => page.evaluate((s) => {
      const e = document.querySelector(s);
      return { width: e.style.width, color: getComputedStyle(e).backgroundColor };
    }, sel);
    let bar = await readBar('[data-m="minis"] [data-f="cpuBar"]');
    expect(bar.width).toBe('74%');
    expect(bar.color).toBe(GREEN);
    const memColor = await page.evaluate(() => getComputedStyle(document.querySelector('[data-m="minis"] [data-f="memN"]')).color);
    expect(memColor).toBe(AMBER);

    await page.click('[data-testid="layout-accounts"]');
    bar = await readBar('[data-a="minis-Codex"] [data-f="usedBar"]');
    expect(bar.width).toBe('0%');
    expect(bar.color).toBe(RED);
    bar = await readBar('[data-a="dictator-Kimi"] [data-f="usedBar"]');
    expect(bar.width).toBe('94%');
    expect(bar.color).toBe(GREEN);
    bar = await readBar('[data-testid="sub-bar-dictator-Kimi-5h"] [data-f="subFill"]');
    expect(bar.width).toBe('77%');
    expect(bar.color).toBe(GREEN);
    bar = await readBar('[data-testid="sub-bar-dictator-Claude-5h"] [data-f="subFill"]');
    expect(bar.width).toBe('9%');
    expect(bar.color).toBe(RED);
    bar = await readBar('[data-testid="sub-bar-dictator-Claude-fable"] [data-f="subFill"]');
    expect(bar.width).toBe('33%');
    expect(bar.color).toBe(GREEN);

    const arc = await page.evaluate(() => {
      const e = document.querySelector('[data-a="minis-Codex"] [data-f="arc"]');
      return { dash: e.getAttribute('stroke-dasharray'), stroke: getComputedStyle(e).stroke };
    });
    expect(parseFloat(arc.dash)).toBe(0);
    expect(arc.stroke).toBe(RED);

    const arcKimi = await page.evaluate(() => {
      const e = document.querySelector('[data-a="dictator-Kimi"] [data-f="arc"]');
      const [filled, total] = e.getAttribute('stroke-dasharray').split(' ').map(Number);
      return { pct: (filled / total) * 100, stroke: getComputedStyle(e).stroke };
    });
    expect(Math.round(arcKimi.pct)).toBe(94);
    expect(arcKimi.stroke).toBe(GREEN);

    const raw = await page.evaluate(async () => {
      const s = await window.sysmon.snapshot();
      const codex = s.accounts.find((a) => a.id === 'minis-Codex');
      const kimi = s.accounts.find((a) => a.id === 'dictator-Kimi');
      return { codex: codex.windows.map((w) => w.used), kimi: kimi.windows.map((w) => w.used) };
    });
    expect(raw.codex).toEqual([100, 0]);
    expect(raw.kimi).toEqual([6, 23]);
    expect(errors).toEqual([]);
  } finally {
    await app.close();
  }
});
