'use strict';
// Durable geometry assertions:
//  - 1a/1c: 2x5 machine grid with each memory/disk metric block centered in its
//    track and never touching the CPU block next to it.
//  - 1b: four-column equal machine columns across the full viewport.
//  - AI: 3x3 equal AI account cards across the full viewport.
const { test, expect } = require('@playwright/test');
const { launch, baseFixture } = require('./helpers.cjs');

const RESOLUTIONS = [
  { width: 1920, height: 720 },
  { width: 1920, height: 1080 },
  { width: 1366, height: 768 },
];

function trackBox(sel, index) {
  const row = document.querySelector(sel);
  const cs = getComputedStyle(row);
  const cols = cs.gridTemplateColumns.split(' ').map(parseFloat);
  const gap = parseFloat(cs.columnGap) || 0;
  let left = row.getBoundingClientRect().left + parseFloat(cs.paddingLeft);
  for (let k = 0; k < index; k++) left += cols[k] + gap;
  return { left, width: cols[index], center: left + cols[index] / 2 };
}

function centerOf(el) {
  const r = el.getBoundingClientRect();
  return { left: r.left, right: r.right, center: r.left + r.width / 2 };
}

for (const res of RESOLUTIONS) {
  test(`1a/1c metric blocks centered in 2x5 machine grid at ${res.width}x${res.height}`, async () => {
    const { app, page, errors } = await launch(baseFixture());
    try {
      await page.setViewportSize(res);
      for (const layout of ['radial', 'numerals']) {
        await page.click(`[data-testid="layout-${layout}"]`);
        await expect(page.locator('#board')).toHaveClass(new RegExp(`lay-${layout}`));
        for (const m of ['minis', 'dictator', 'umac', 'maxis', 'liberator', 'rog', 'build1', 'staging', 'server1', 'server2']) {
          const rowSel = `[data-m="${m}"]`;
          const stats = page.locator(`${rowSel} .mstat`);
          await expect(stats).toHaveCount(2);
          const measured = await page.evaluate(([sel, trackFn, centerFn]) => {
            const track = eval(`(${trackFn})`);
            const center = eval(`(${centerFn})`);
            const row = document.querySelector(sel);
            const [mem, disk] = row.querySelectorAll('.mstat');
            const cpu = row.children[1];
            return {
              mem: center(mem), disk: center(disk), cpu: center(cpu),
              memLbl: center(mem.querySelector('.lbl')), diskLbl: center(disk.querySelector('.lbl')),
              memTrack: track(sel, 2), diskTrack: track(sel, 3),
            };
          }, [rowSel, trackBox.toString(), centerOf.toString()]);
          expect(Math.abs(measured.mem.center - measured.memTrack.center)).toBeLessThanOrEqual(2);
          expect(Math.abs(measured.disk.center - measured.diskTrack.center)).toBeLessThanOrEqual(2);
          expect(Math.abs(measured.memLbl.center - measured.mem.center)).toBeLessThanOrEqual(2);
          expect(Math.abs(measured.diskLbl.center - measured.disk.center)).toBeLessThanOrEqual(2);
          expect(measured.mem.left - measured.cpu.right).toBeGreaterThanOrEqual(4);
        }
        expect(errors).toEqual([]);
      }
    } finally {
      await app.close();
    }
  });

  test(`1b four-column machine grid and AI 3x3 account grid at ${res.width}x${res.height}`, async () => {
    const { app, page, errors } = await launch(baseFixture());
    try {
      await page.setViewportSize(res);
      await page.click('[data-testid="layout-bars"]');
      await expect(page.locator('#board')).toHaveClass(/lay-bars/);
      const cols = await page.evaluate(() => [...document.querySelectorAll('.bcol')].map(e => {
        const r = e.getBoundingClientRect();
        return { id: e.dataset.m, left: Math.round(r.left), top: Math.round(r.top), width: r.width, height: r.height };
      }));
      expect(cols.length).toBe(10);
      expect(new Set(cols.map(c => c.top)).size).toBe(3);
      expect(new Set(cols.map(c => c.left)).size).toBe(4);
      const clipped = await page.evaluate(() => [...document.querySelectorAll('.bcol')].filter(c => c.scrollWidth > c.clientWidth + 1 || c.scrollHeight > c.clientHeight + 1).map(c => c.dataset.m));
      expect(clipped).toEqual([]);

      await page.click('[data-testid="layout-accounts"]');
      await expect(page.locator('#board')).toHaveClass(/lay-accounts/);
      const cards = await page.evaluate(() => [...document.querySelectorAll('.acard')].map(e => {
        const r = e.getBoundingClientRect();
        return { id: e.dataset.a, left: Math.round(r.left), top: Math.round(r.top), width: r.width, height: r.height };
      }));
      expect(cards.length).toBe(9);
      expect(new Set(cards.map(c => c.top)).size).toBe(3);
      expect(new Set(cards.map(c => c.left)).size).toBe(3);
      const clippedAccts = await page.evaluate(() => [...document.querySelectorAll('.acard')].filter(c => {
        const top = c.querySelector('.top').getBoundingClientRect();
        const mid = c.querySelector('.mid').getBoundingClientRect();
        const foot = c.querySelector('.foot').getBoundingClientRect();
        const info = c.querySelector('.info');
        return c.scrollWidth > c.clientWidth + 1 || c.scrollHeight > c.clientHeight + 1
          || mid.top < top.bottom - 1 || foot.top < mid.bottom - 1
          || info.scrollHeight > mid.height + 2;
      }).map(c => c.dataset.a));
      expect(clippedAccts).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await app.close();
    }
  });
}
