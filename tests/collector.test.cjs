'use strict';
// Deterministic tests: all providers run with injected stubs. No live account,
// network, or credential reads happen here (CI-safe on every platform).
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const {
  machine, accounts, claude, claudeCli, kimi, codex, grok, antigravity, glm, muse,
  kimiWindows, codexWindows, claudeUsageWindows, grokWindows, antigravitySummaryWindows, antigravityModelWindows, glmWindows, museWindows, decodeGoKeyring,
  parseNvidia, parseIoreg, parseMacVram, rc6Busy, linuxDistro,
} = require('../app/collector.cjs');

test('Linux uses the distribution ID, not its parent or display name', () => {
  assert.strictEqual(linuxDistro(() => 'NAME="Ubuntu"\nID="ubuntu"\n'), 'ubuntu');
  assert.strictEqual(linuxDistro(() => 'ID_LIKE=ubuntu\nID=linuxmint\n'), 'linuxmint');
  assert.strictEqual(linuxDistro(file => {
    if (file === '/etc/os-release') throw new Error('unavailable');
    return 'ID=debian';
  }), 'debian');
  assert.strictEqual(linuxDistro(() => 'NAME=Ubuntu'), undefined);
});

test('kimiWindows maps all three live schema shapes; malformed never becomes 0', () => {
  const w = kimiWindows({
    usage: { limit: 100, used: 25, remaining: 75, resetTime: '2026-10-05T00:00:00Z' },
    limits: [{ window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: 50, used: 40, remaining: 10, resetTime: '2026-10-01T20:00:00Z' } }],
    usages: { limit_5h: { used_ratio: 0.8, reset_time: '2026-10-01T20:00:00Z' }, limit_7d: { used_ratio: 0.25, reset_time: '2026-10-05T00:00:00Z' }, junk: { used_ratio: 7 }, also_junk: { used_ratio: 'x' } },
  });
  const byLabel = Object.fromEntries(w.map((x) => [x.label, x]));
  assert.strictEqual(Math.round(byLabel['5h'].used), 80);
  assert.strictEqual(Math.round(byLabel['7d'].used), 25);
  assert.strictEqual(byLabel['5h'].resetAt, Date.parse('2026-10-01T20:00:00Z'));
  assert.ok(!('junk' in byLabel) && !('also_junk' in byLabel));
  assert.strictEqual(byLabel['Kimi · weekly'].used, 25);
  assert.strictEqual(byLabel['Kimi · weekly'].main, true);
  assert.strictEqual(byLabel['Kimi · weekly'].resetAt, Date.parse('2026-10-05T00:00:00Z'));
  assert.deepStrictEqual(kimiWindows({}), []);
  assert.strictEqual(kimiWindows({ usages: { limit_5h: { used_ratio: 0.1 } } })[0].resetAt, null);
});

test('kimiWindows prefers authoritative detailed limits over conflicting compat ratios', () => {
  const detailReset = '2026-10-01T23:00:00Z';
  const w = kimiWindows({
    usage: { limit: 500, used: 55, remaining: 445, resetTime: '2026-10-08T00:00:00Z' },
    limits: [
      { name: '5h', window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: 100, used: 24, remaining: 76, resetTime: detailReset } },
      { name: '7d', window: { duration: 7, timeUnit: 'TIME_UNIT_DAY' }, detail: { limit: 200, used: 0, remaining: 200, resetTime: '2026-10-07T00:00:00Z' } },
    ],
    usages: { limit_5h: { used_ratio: 0, reset_time: '2026-10-01T20:00:00Z' }, limit_7d: { used_ratio: 0, reset_time: '2026-10-07T00:00:00Z' } },
  });
  const byLabel = Object.fromEntries(w.map((x) => [x.label, x]));
  assert.strictEqual(byLabel['5h'].used, 24);
  assert.strictEqual(byLabel['5h'].resetAt, Date.parse(detailReset));
  assert.strictEqual(byLabel['7d'].used, 0);
  assert.strictEqual(byLabel['Kimi · weekly'].used, 11);
});

test('kimiWindows drops null/empty/boolean ratios and corrupt limit pairs', () => {
  const w = kimiWindows({ usages: { a: { used_ratio: null }, b: { used_ratio: '' }, c: { used_ratio: true }, d: { used_ratio: 0 } } });
  assert.strictEqual(w.length, 1);
  assert.strictEqual(w[0].used, 0);
  const w2 = kimiWindows({ limits: [{ name: 'fromRemaining', detail: { limit: 100, used: null, remaining: 25 } }, { name: 'bad', detail: { limit: 100, used: 150 } }] });
  assert.strictEqual(w2.length, 1);
  assert.strictEqual(w2[0].used, 75);
});

test('codexWindows labels spans accurately, handles individualLimit, and drops malformed', () => {
  const w = codexWindows({ rateLimitsByLimitId: {
    base_model_inference: { limitId: 'base_model_inference', limitName: 'gpt-reserve', primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: 1790950962 } },
    codex: { limitId: 'codex', limitName: null, primary: { usedPercent: 85, windowDurationMins: 10080, resetsAt: 1791320391 }, individualLimit: { remainingPercent: 40, resetsAt: 1792000000 } },
    broken: { limitId: 'broken', primary: { usedPercent: 'nope', windowDurationMins: 60 } },
  } });
  assert.strictEqual(w.length, 3);
  assert.strictEqual(w[0].main, true);
  assert.strictEqual(w[0].used, 85);
  assert.strictEqual(w[0].resetAt, 1791320391 * 1000);
  const ind = w.find((x) => x.label === 'Codex · monthly');
  assert.strictEqual(ind.used, 60);
  assert.deepStrictEqual(codexWindows(null), []);
});

function fakeCodexSpawn(lines, { errorOn2 = null } = {}) {
  return () => {
    const child = new EventEmitter();
    child.stdin = { write(x) { const v = JSON.parse(x); if (v.id === 1) reply(1); if (v.id === 2) reply(2); }, on() {} };
    child.stderr = { resume() {} };
    child.kill = () => {};
    function reply(id) {
      const payload = id === 1 ? { id: 1, result: {} } : (errorOn2 ? { id: 2, error: { message: errorOn2 } } : { id: 2, result: lines });
      setImmediate(() => child.stdout.emit('data', Buffer.from(JSON.stringify(payload) + '\n')));
    }
    child.stdout = new EventEmitter();
    return child;
  };
}

test('codex provider parses RPC result and maps 401 errors to auth', async () => {
  const result = await codex({ spawn: fakeCodexSpawn({ rateLimitsByLimitId: { codex: { limitId: 'codex', primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1791000000 } } } }), command: '/nonexistent' });
  assert.strictEqual(result.status, 'live');
  assert.strictEqual(result.windows[0].used, 42);
  assert.strictEqual(result.windows[0].label, 'Codex · 5h');

  const res = await accounts({ codex: { spawn: fakeCodexSpawn(null, { errorOn2: '401 Unauthorized' }), command: '/x' } }, ['Codex']);
  assert.strictEqual(res[0].status, 'auth');
});

function fakeClaudeSpawn(initResp, usageResp) {
  return () => {
    const child = new EventEmitter();
    child.stdin = {
      write(x) {
        const v = JSON.parse(x);
        if (v.request?.subtype === 'initialize') {
          setImmediate(() => child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: v.request_id, response: initResp } }) + '\n')));
        } else if (v.request?.subtype === 'get_usage') {
          setImmediate(() => child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: v.request_id, response: usageResp } }) + '\n')));
        }
      },
      on() {},
    };
    child.stderr = { resume() {} };
    child.kill = () => {};
    child.stdout = new EventEmitter();
    return child;
  };
}

test('claudeCli parses T3 get_usage payload including model_scoped and signed-out auth state', async () => {
  const live = await claudeCli({
    command: '/fake/claude',
    spawn: fakeClaudeSpawn(
      { account: { email: 'user@example.com', subscriptionType: 'Claude Ultra' } },
      {
        subscription_type: 'max',
        rate_limits_available: true,
        rate_limits: {
          seven_day: { utilization: 64, resets_at: '2026-12-13T15:00:00Z' },
          model_scoped: [{ display_name: 'Fable', utilization: 67, resets_at: '2026-12-13T15:00:00Z' }],
        },
      },
    ),
  });
  assert.strictEqual(live.status, 'live');
  assert.strictEqual(live.plan, 'Claude Ultra');
  assert.strictEqual(live.windows[0].label, 'seven day');
  assert.strictEqual(live.windows[0].used, 64);
  assert.strictEqual(live.windows[1].label, 'seven day fable');
  assert.strictEqual(live.windows[1].used, 67);

  const signedOut = await claudeCli({
    command: '/fake/claude',
    spawn: fakeClaudeSpawn({}, { subscription_type: null, rate_limits_available: false, rate_limits: null }),
  });
  assert.strictEqual(signedOut.status, 'auth');
});

test('claude OAuth fallback handles signed-out, expired, and live shapes', async () => {
  const r = await claude({ readJson: () => ({ claudeAiOauth: { accessToken: '', expiresAt: 0 } }), fetchJson: () => { throw new Error('must not fetch'); } });
  assert.strictEqual(r.status, 'auth');
  const expired = await claude({ readJson: () => ({ claudeAiOauth: { accessToken: 'x', expiresAt: Date.now() - 1000 } }), fetchJson: () => { throw new Error('must not fetch'); } });
  assert.strictEqual(expired.status, 'auth');
  const live = await claude({
    readJson: () => ({ claudeAiOauth: { accessToken: 'x', expiresAt: Date.now() + 3600e3 } }),
    fetchJson: async () => ({ five_hour: { utilization: 62, resets_at: '2026-10-01T20:00:00Z' }, seven_day: { utilization: 12 }, junk: { utilization: 'x' } }),
  });
  assert.strictEqual(live.status, 'live');
  assert.strictEqual(live.windows.length, 2);
  assert.strictEqual(live.windows[0].label, 'seven day');
  assert.strictEqual(live.windows[1].label, 'five hour');
  assert.strictEqual(claudeUsageWindows(null).length, 0);
});

test('grok uses T3 billing API, handles weekly/monthly periods, privacy mode 403, and missing auth', async () => {
  const w = grokWindows({ config: { creditUsagePercent: 23, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-12-07T00:00:00Z', end: '2026-12-14T00:00:00Z' } } });
  assert.strictEqual(w[0].label, 'Grok · weekly');
  assert.strictEqual(w[0].used, 23);
  assert.strictEqual(w[0].resetAt, Date.parse('2026-12-14T00:00:00Z'));

  const live = await grok({
    env: {},
    readJson: () => ({ 'https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828': { key: 'tok', email: 'u@example.com' } }),
    fetchJson: async () => ({ config: { creditUsagePercent: 25, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: '2026-12-14T00:00:00Z' } } }),
  });
  assert.strictEqual(live.status, 'live');
  assert.strictEqual(live.windows[0].used, 25);

  const privacy = await grok({
    env: {},
    readJson: () => ({ 'https://accounts.x.ai/sign-in': { key: 'tok' } }),
    fetchJson: async () => { throw Object.assign(new Error('403'), { status: 403, body: '{"error":"WKE=privacy-mode: enable privacy"}' }); },
  });
  assert.strictEqual(privacy.status, 'unavailable');
  assert.match(privacy.message, /Privacy Mode/i);

  const noCred = await grok({ env: {}, readJson: () => null });
  assert.strictEqual(noCred.status, 'auth');
});

test('antigravity parses T3 summaryWindows, modelWindows fallback, and go-keyring decoding', async () => {
  assert.strictEqual(decodeGoKeyring('go-keyring-base64:' + Buffer.from('{"a":1}').toString('base64')), '{"a":1}');
  assert.strictEqual(decodeGoKeyring('go-keyring-encoded:' + Buffer.from('{"b":2}').toString('hex')), '{"b":2}');
  const summary = antigravitySummaryWindows({
    groups: [
      { displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.35, resetTime: '2026-12-13T23:52:27Z' }, { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.98, resetTime: '2026-12-09T13:45:25Z' }] },
      { displayName: 'Claude and GPT models', buckets: [{ bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.25, resetTime: '2026-12-14T19:16:52Z' }] },
    ],
  });
  assert.strictEqual(summary.length, 3);
  assert.strictEqual(summary[0].label, 'Gemini · weekly');
  assert.strictEqual(Math.round(summary[0].used), 65);
  assert.strictEqual(summary[0].main, true);
  assert.strictEqual(summary[2].label, 'Claude & GPT · weekly');

  const models = antigravityModelWindows({ models: { 'gemini-4': { modelProvider: 'MODEL_PROVIDER_GOOGLE', weeklyQuotaInfo: { remainingFraction: 0.4, resetTime: '2026-12-13T00:00:00Z' } } } });
  assert.strictEqual(Math.round(models[0].used), 60);

  const live = await antigravity({
    profiles: [],
    readKeyring: async () => 'go-keyring-base64:' + Buffer.from(JSON.stringify({ token: { access_token: 'tok', expiry: new Date(Date.now() + 3600e3).toISOString() }, id_token_email: 'u@example.com' })).toString('base64'),
    postJson: async (url) => url.includes('daily') ? { groups: [{ buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.4, resetTime: '2026-12-13T00:00:00Z' }] }] } : { groups: [] },
  });
  assert.strictEqual(live.status, 'live');
  assert.strictEqual(Math.round(live.windows[0].used), 60);
});

test('glm parses Z.ai quota windows and handles missing key', async () => {
  const w = glmWindows({
    data: {
      level: 'max',
      limits: [
        { type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 28000, currentValue: 0, remaining: 28000, percentage: 0 },
        { type: 'CREDIT_LIMIT', unit: 6, number: 1, usage: 140000, currentValue: 78923, remaining: 61076, percentage: 56, nextResetTime: 1797114515983 },
      ],
    },
  });
  assert.strictEqual(w.length, 2);
  assert.strictEqual(w[0].label, '5h');
  assert.strictEqual(w[1].label, 'GLM · weekly');
  assert.strictEqual(w[1].used, 56);
  assert.strictEqual(w[1].main, true);

  const live = await glm({
    env: { ZAI_CODING_PLAN_API_KEY: 'key' },
    fetchJson: async () => ({ data: { level: 'max', limits: [{ unit: 6, number: 1, percentage: 56, nextResetTime: 1797114515983 }] } }),
  });
  assert.strictEqual(live.status, 'live');
  assert.strictEqual(live.plan, 'max');
  const missing = await glm({ env: {}, readJson: () => null });
  assert.strictEqual(missing.status, 'auth');
});

function fakeMuseSpawn(refreshResp, accountResp) {
  return () => {
    const child = new EventEmitter();
    child.stdin = {
      write(x) {
        const v = JSON.parse(x);
        if (v.id === 1) setImmediate(() => child.stdout.emit('data', Buffer.from(JSON.stringify({ id: 1, result: {} }) + '\n')));
        if (v.id === 2) setImmediate(() => child.stdout.emit('data', Buffer.from(JSON.stringify({ id: 2, ...refreshResp }) + '\n')));
        if (v.id === 3) setImmediate(() => child.stdout.emit('data', Buffer.from(JSON.stringify({ id: 3, ...accountResp }) + '\n')));
      },
      on() {},
    };
    child.stderr = { resume() {} };
    child.kill = () => {};
    child.stdout = new EventEmitter();
    return child;
  };
}

test('muse parses MSP usage/refresh for live subscription and truthful no-subscription state', async () => {
  const w = museWindows({ tier: 'pro', observedAtMs: 1000, window: { usedPercent: 15, resetsAtMs: 2000, windowDurationMins: 300 }, weekly: { usedPercent: 40, resetsAtMs: 3000 } });
  assert.strictEqual(w[0].label, 'Muse · weekly');
  assert.strictEqual(w[0].used, 40);
  assert.strictEqual(w[1].label, '5h');

  const live = await muse({
    command: '/fake/muse',
    spawn: fakeMuseSpawn(
      { result: { subscriptionActive: true, tierName: 'Pro', usage: { tier: 'pro', observedAtMs: Date.now(), window: { usedPercent: 10, resetsAtMs: Date.now() + 3600e3, windowDurationMins: 300 }, weekly: { usedPercent: 30, resetsAtMs: Date.now() + 86400e3 } } } },
      { result: { state: 'accountLogin', label: 'u@example.com' } },
    ),
  });
  assert.strictEqual(live.status, 'live');
  assert.strictEqual(live.plan, 'Pro');
  assert.strictEqual(live.windows[0].used, 30);

  const noSub = await muse({
    command: '/fake/muse',
    spawn: fakeMuseSpawn({ result: { subscriptionActive: false } }, { result: { state: 'accountLogin', label: 'u@example.com' } }),
  });
  assert.strictEqual(noSub.status, 'unavailable');
  assert.match(noSub.message, /No active subscription/);
});

test('kimi expired OAuth falls back to injected kimix token; missing everything is unavailable', async () => {
  const expiredCred = { access_token: 'x', expires_at: Math.floor(Date.now() / 1000) - 10 };
  const live = await kimi({
    readJson: (p) => p.includes('kimi-code.json') ? expiredCred : null,
    tokenFor: () => ({ token: 'stubbed', via: 'kimix' }),
    fetchJson: async url => url.endsWith('/me')
      ? { email: 'Example@example.com', global_id: 'person-123' }
      : { usages: { limit_5h: { used_ratio: 0.5, reset_time: '2026-10-01T20:00:00Z' } } },
  });
  assert.strictEqual(live.status, 'live');
  assert.strictEqual(live.windows[0].used, 50);
  assert.match(live.identity, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(live).includes('example.com'), false);
  await assert.rejects(kimi({ readJson: () => null, tokenFor: () => null, readFile: () => { throw new Error('none'); } }), /missing/);
  const viaAccounts = await accounts({ kimi: { readJson: () => null, tokenFor: () => null, readFile: () => { throw new Error('none'); } } }, ['Kimi']);
  assert.strictEqual(viaAccounts[0].status, 'unavailable');
});

test('machine collector returns real local metrics (host resources only)', async () => {
  const r = await machine();
  assert.strictEqual(r.hostname, os.hostname());
  assert.ok(r.cores >= 1);
  assert.ok(r.cpu === null || (r.cpu >= 0 && r.cpu <= 100));
  assert.ok(r.mem > 0 && r.mem <= 100);
  assert.ok(r.uptime > 0);
});

test('GPU parsers read real values and never turn missing data into 0', () => {
  assert.deepStrictEqual(parseNvidia('38, 20787, 24576\n'), { gpu: 38, vram: 100 * 20787 / 24576, vramUsed: 20787 / 1024, vramTotal: 24 });
  assert.strictEqual(parseNvidia(''), null);
  assert.strictEqual(parseIoreg('"PerformanceStatistics" = {"Device Utilization %"=72}'), 72);
  assert.strictEqual(parseIoreg('no accelerators'), null);
  assert.deepStrictEqual(parseMacVram('{"Alloc system memory"=4294967296,"In use system memory"=290570240}', 16 * 2 ** 30), { vram: 25, vramUsed: 4, vramTotal: 16 });
  assert.strictEqual(parseMacVram('{"inUseVidMemoryBytes"=0}', 16 * 2 ** 30), null);
  assert.strictEqual(rc6Busy({ at: 1000, ms: 500 }, { at: 2000, ms: 1000 }), 50);
  assert.strictEqual(rc6Busy(null, { at: 2000, ms: 1000 }), null);
});
