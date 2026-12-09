'use strict';
// Claude sign-in control on the AI accounts screen: both Claude cards (auth and
// stale) expose a real sign-in action. In SYSMON_TEST the main process records
// the allowlisted launch instead of spawning a terminal.
const { test, expect } = require('@playwright/test');
const { launch, baseFixture } = require('./helpers.cjs');

const SSH = {
  minis: { dns: 'ondre@Minis.local', ip: 'ondre@192.168.1.165' },
  dictator: { dns: 'dictator@dictator.local', ip: 'dictator@192.168.1.229' },
};

test('both Claude cards sign in via allowlisted hosts, deduped and validated', async () => {
  const { app, page, errors } = await launch(baseFixture());
  try {
    await page.click('[data-testid="layout-accounts"]');
    const snap = await page.evaluate(() => window.sysmon.snapshot());
    const localOf = Object.fromEntries(snap.machines.map((m) => [m.id, m.local]));
    const log = () => page.evaluate(() => window.sysmon.testClaudeLogins());
    const spawnCount = async () => (await log()).filter((e) => e.command).length;

    const minisBtn = page.locator('[data-a="minis-Claude"] [data-testid="connect-claude-minis"]').first();
    const dictatorBtn = page.locator('[data-a="dictator-Claude"] [data-testid="connect-claude-dictator"]').first();
    await expect(minisBtn).toHaveText('Sign in');
    await expect(dictatorBtn).toHaveText('Renew sign-in');

    for (const [host, btn, card] of [['minis', minisBtn, 'minis-Claude'], ['dictator', dictatorBtn, 'dictator-Claude']]) {
      const before = (await log()).length;
      const spawnsBefore = await spawnCount();
      await btn.click();
      await expect(page.locator(`[data-a="${card}"] [data-f="msg"]`).first()).toContainText('Sign-in opened in a terminal');
      const events = (await log()).slice(before);
      expect(events.filter((e) => e.command).length).toBe(1);
      expect(await spawnCount()).toBe(spawnsBefore + 1);
      const text = JSON.stringify(events);
      expect(text).toContain('claude auth login --claudeai');
      expect(text).not.toContain('--console');
      if (localOf[host]) {
        expect(text).not.toContain('ssh -o ConnectTimeout');
      } else {
        expect(text).toContain(`ssh -o ConnectTimeout=10 -t ${SSH[host].dns}`);
        expect(text).toContain(SSH[host].ip);
      }
    }

    const dup = await page.evaluate(() => window.sysmon.connectClaude('minis'));
    expect(dup.ok).toBe(false);
    expect(dup.message).toMatch(/already open/);
    expect(await spawnCount()).toBe(2);

    await expect(page.evaluate(() => window.sysmon.connectClaude('umac'))).rejects.toThrow();
    await expect(page.evaluate(() => window.sysmon.connectClaude('build1'))).rejects.toThrow();
    expect(await spawnCount()).toBe(2);
    expect(errors).toEqual([]);
  } finally {
    await app.close();
  }
});

test('Claude sign-in buttons appear only on the AI screen, never on machine layouts', async () => {
  const { app, page, errors } = await launch(baseFixture());
  try {
    for (const layout of ['radial', 'bars', 'numerals']) {
      await page.click(`[data-testid="layout-${layout}"]`);
      await expect(page.locator('[data-testid="connect-claude-minis"]')).toHaveCount(0);
      await expect(page.locator('[data-testid="connect-claude-dictator"]')).toHaveCount(0);
    }
    await page.click('[data-testid="layout-accounts"]');
    await expect(page.locator('[data-testid="connect-claude-minis"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="connect-claude-dictator"]')).toHaveCount(1);
    expect(errors).toEqual([]);
  } finally {
    await app.close();
  }
});
