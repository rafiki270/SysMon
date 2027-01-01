// Runs locally or over SSH stdin. Only projected metrics leave this process.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const home = os.homedir();
const delay = ms => new Promise(r => setTimeout(r, ms));
const readJson = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const safeError = e => e.status ? `HTTP ${e.status}${e.status === 401 ? ' · sign in again' : e.status === 429 ? ' · throttled' : ''}` : e.code === 'ENOENT' ? 'CLI or credentials unavailable' : 'Provider unavailable';
const auth = (vendor, message) => ({ vendor, status: 'auth', message, windows: [] });
// 401/403 or an explicitly revoked/expired session means the user must sign in again.
const isAuthError = e => e.status === 401 || e.status === 403 || /401|403|unauthorized|revoked/i.test(String(e?.rpcMessage || ''));
async function command(file, args, opts = {}) { return (await exec(file, args, { timeout: 10000, windowsHide: true, maxBuffer: 1024 * 1024, ...opts })).stdout.trim(); }
function cpuSnapshot() { return os.cpus().reduce((a, c) => { a.idle += c.times.idle; a.total += Object.values(c.times).reduce((x, y) => x + y, 0); return a; }, { idle: 0, total: 0 }); }
// GPU utilization without elevated rights; anything unreadable stays null.
const pctOrNull = v => Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : null;
// nvidia-smi rows "util, MiB used, MiB total": busiest GPU, VRAM summed, in GiB.
function parseNvidia(out) {
  const rows = String(out || '').split('\n').map(l => l.split(',').map(x => Number(x.trim()))).filter(r => r.length === 3 && r.every(Number.isFinite) && r[2] > 0);
  if (!rows.length) return null;
  const used = rows.reduce((s, r) => s + r[1], 0), total = rows.reduce((s, r) => s + r[2], 0);
  return { gpu: pctOrNull(Math.max(...rows.map(r => r[0]))), vram: pctOrNull(100 * used / total), vramUsed: used / 1024, vramTotal: total / 1024 };
}
async function nvidia() { try { return parseNvidia(await command('nvidia-smi', ['--query-gpu=utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'])); } catch { return null; } }
// macOS: IOAccelerator PerformanceStatistics, busiest accelerator.
function parseIoreg(out) { const v = [...String(out || '').matchAll(/"Device Utilization %"=(\d+)/g)].map(m => Number(m[1])); return v.length ? pctOrNull(Math.max(...v)) : null; }
// Apple silicon shares system RAM with the GPU: bytes allocated to it, out of all
// RAM, in GiB. "Alloc" still counts a loaded but idle AI model; "In use" does not.
function parseMacVram(out, total) {
  const m = String(out || '').match(/"Alloc system memory"=(\d+)/);
  if (!m || !(total > 0)) return null;
  const used = Number(m[1]);
  return { vram: pctOrNull(100 * used / total), vramUsed: used / 2 ** 30, vramTotal: total / 2 ** 30 };
}
const drmCards = () => { try { return fs.readdirSync('/sys/class/drm').filter(x => /^card\d+$/.test(x)); } catch { return []; } };
// Intel on Linux: share of time the GPU spent out of its RC6 idle state.
function rc6Snapshot() {
  for (const d of drmCards()) for (const p of [`/sys/class/drm/${d}/gt/gt0/rc6_residency_ms`, `/sys/class/drm/${d}/power/rc6_residency_ms`]) {
    try { const ms = Number(fs.readFileSync(p, 'utf8')); if (Number.isFinite(ms)) return { at: Date.now(), ms }; } catch {}
  }
  return null;
}
function rc6Busy(a, b) { return a && b && b.at > a.at ? pctOrNull(100 * (1 - (b.ms - a.ms) / (b.at - a.at))) : null; }
// AMD on Linux reports utilization directly.
function sysfsBusy() {
  for (const d of drmCards()) { try { const v = Number(fs.readFileSync(`/sys/class/drm/${d}/device/gpu_busy_percent`, 'utf8')); if (Number.isFinite(v)) return pctOrNull(v); } catch {} }
  return null;
}
// Project just the OS identifier. ID_LIKE also includes Ubuntu derivatives.
function linuxDistro(read = fs.readFileSync) {
  for (const file of ['/etc/os-release', '/usr/lib/os-release']) {
    try {
      const id = read(file, 'utf8').match(/^ID=["']?([a-z0-9._-]+)["']?\s*$/m)?.[1];
      if (id) return id;
    } catch {}
  }
  return undefined;
}

async function machine() {
  const linux = os.platform() === 'linux';
  const a = cpuSnapshot(), ga = linux ? rc6Snapshot() : null; const nv = nvidia(); await delay(1000); const b = cpuSnapshot(), gb = linux ? rc6Snapshot() : null;
  let gpu = null, vram = null;
  const cpu = b.total > a.total ? 100 * (1 - (b.idle - a.idle) / (b.total - a.total)) : null;
  let memTotal = os.totalmem(), memUsed = memTotal - os.freemem(), diskTotal = null, diskFree = null, topProc = null, topPct = null;
  if (os.platform() === 'win32') {
    const raw = await command('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$o=Get-CimInstance Win32_OperatingSystem; $d=Get-CimInstance Win32_LogicalDisk -Filter "DeviceID=\'C:\'"; $g=Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -ErrorAction SilentlyContinue | Group-Object {$_.Name -replace \'^pid_\\d+_\',\'\'} | ForEach-Object {($_.Group | Measure-Object UtilizationPercentage -Sum).Sum} | Measure-Object -Maximum; @{gpu=$(if($g.Count){[double]$g.Maximum}else{$null});memTotal=[double]$o.TotalVisibleMemorySize*1024;memUsed=([double]$o.TotalVisibleMemorySize-[double]$o.FreePhysicalMemory)*1024;diskTotal=[double]$d.Size;diskFree=[double]$d.FreeSpace} | ConvertTo-Json -Compress']);
    const v = JSON.parse(raw); ({ memTotal, memUsed, diskTotal, diskFree } = v); gpu = pctOrNull(v.gpu);
  } else {
    const disk = fs.statfsSync('/'); diskTotal = Number(disk.blocks) * Number(disk.bsize); diskFree = Number(disk.bavail) * Number(disk.bsize);
    if (os.platform() === 'linux') {
      const info = fs.readFileSync('/proc/meminfo', 'utf8'); const available = Number(info.match(/MemAvailable:\s+(\d+)/)?.[1]); if (available) memUsed = memTotal - available * 1024;
    } else if (os.platform() === 'darwin') {
      const vm = await command('/usr/bin/vm_stat', []); const page = Number(vm.match(/page size of (\d+)/)?.[1] || 4096);
      const pages = label => Number(vm.match(new RegExp(label + ':\\s+(\\d+)'))?.[1] || 0);
      memUsed = (pages('Pages active') + pages('Pages wired down') + pages('Pages occupied by compressor')) * page;
      try { const out = await command('/usr/sbin/ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator']); gpu = parseIoreg(out); vram = parseMacVram(out, memTotal); } catch {}
    }
    if (linux) gpu = sysfsBusy() ?? rc6Busy(ga, gb);
    const procs = (await command('/bin/ps', ['-A', '-o', 'pcpu=,comm='])).split('\n').map(x => x.trim().match(/^([\d.]+)\s+(.+)$/)).filter(Boolean).sort((x, y) => Number(y[1]) - Number(x[1]));
    if (procs[0]) { topProc = path.basename(procs[0][2]); topPct = Number(procs[0][1]); }
  }
  // A discrete NVIDIA card is the GPU that matters.
  const n = await nv; if (n) { gpu = n.gpu; vram = n; }
  return { hostname: os.hostname(), distro: linux ? linuxDistro() : undefined, os: os.platform() === 'win32' ? 'WINDOWS' : os.platform() === 'darwin' ? 'MAC' : 'LINUX', cores: os.cpus().length, cpu, gpu, vram: vram?.vram ?? null, vramUsed: vram?.vramUsed ?? null, vramTotal: vram?.vramTotal ?? null, mem: 100 * memUsed / memTotal, memUsed: memUsed / 1e9, memTotal: memTotal / 1e9, disk: diskTotal ? 100 * (diskTotal - diskFree) / diskTotal : null, diskFree: diskFree == null ? null : diskFree / 1e9, uptime: os.uptime(), load: os.platform() === 'win32' ? null : os.loadavg()[0], topProc, topPct, sampledAt: Date.now() };
}

async function fetchJson(url, token, headers = {}) {
  const h = token ? { Authorization: `Bearer ${token}`, ...headers } : { ...headers };
  const r = await fetch(url, { headers: h, signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (!r.ok) { const e = new Error('Request failed'); e.status = r.status; e.retryAfter = r.headers.get('retry-after'); try { e.body = await r.text(); } catch {} throw e; }
  return r.json();
}
async function postJson(url, body, headers = {}) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(12000), redirect: 'manual' });
  if (!r.ok) { const e = new Error('Request failed'); e.status = r.status; e.retryAfter = r.headers.get('retry-after'); throw e; }
  return r.json();
}

// null/undefined/''/booleans are missing data, not 0%; only real numbers and numeric strings count.
const finitePct = v => { if (v == null || v === '' || typeof v === 'boolean') return null; const n = Number(v); return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null; };
const clampPct = v => { if (v == null || v === '' || typeof v === 'boolean') return null; const n = Number(v); return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null; };
const parseReset = v => { if (v == null) return null; const t = typeof v === 'number' ? (v > 1e12 ? v : v * 1000) : Date.parse(v); return Number.isFinite(t) ? t : null; };
// A quota quantity (used/remaining) is a real non-negative number only;
// null/''/booleans must not coerce to 0.
const finiteQty = v => { if (v == null || v === '' || typeof v === 'boolean') return null; const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; };
// Derive used quota from `used`, else from `remaining`; drop the window when
// neither is valid or values contradict the limit. Never fabricate 0.
function quotaUsed(d) {
  const limit = finiteQty(d?.limit);
  if (!(limit > 0)) return null;
  const usedN = finiteQty(d?.used), remaining = finiteQty(d?.remaining);
  if (usedN != null && usedN <= limit) return { usedPct: 100 * usedN / limit };
  if (remaining != null && remaining <= limit) return { usedPct: 100 * (limit - remaining) / limit };
  return null;
}
function formatSpan(mins) {
  const m = Number(mins);
  if (!Number.isFinite(m) || m <= 0) return '';
  if (m >= 43200 && m % 43200 === 0) return 'monthly';
  if (m % 10080 === 0) return 'weekly';
  if (m % 1440 === 0) return `${m / 1440}d`;
  if (m % 60 === 0) return `${m / 60}h`;
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/* ---------- Codex (T3: codex app-server account/rateLimits/read) ---------- */

function codexCommand(homeDir = home) {
  const paths = os.platform() === 'win32'
    ? [path.join(homeDir, 'AppData/Roaming/npm/node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe'), 'C:\\ProgramData\\npm\\codex.cmd']
    : [path.join(homeDir, '.local/share/codex-cli/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex'), path.join(homeDir, '.local/bin/codex'), '/Applications/Codex.app/Contents/Resources/codex'];
  return paths.find(p => fs.existsSync(p)) || 'codex';
}
// Turn the Codex app-server rate-limit payload into windows. The main bucket
// (limitId "codex" / the root rateLimits object) always leads; reserve buckets
// and monthly individualLimit follow compactly. Malformed entries are dropped.
function codexWindows(result) {
  const all = result?.rateLimitsByLimitId ? Object.values(result.rateLimitsByLimitId) : [result?.rateLimits];
  const windows = [];
  for (const l of all.filter(Boolean)) {
    const isMain = l.limitId === 'codex' || (!l.limitId && !l.limitName);
    const name = isMain ? 'Codex' : (l.limitName || l.limitId || 'Codex');
    const isMonthlyPlan = l.planType === 'free' || l.planType === 'go';
    for (const [key, fallbackMins] of [['primary', isMonthlyPlan ? 43200 : 300], ['secondary', 10080]]) {
      const w = l[key];
      if (!w) continue;
      const used = finitePct(w.usedPercent);
      if (used == null) continue;
      const mins = Number.isFinite(Number(w.windowDurationMins)) && Number(w.windowDurationMins) > 0 ? Number(w.windowDurationMins) : fallbackMins;
      const span = formatSpan(mins);
      windows.push({ label: span ? `${name} · ${span}` : name, used, resetAt: parseReset(w.resetsAt), main: isMain });
    }
    const ind = l.individualLimit;
    if (ind && finitePct(ind.remainingPercent) != null) {
      windows.push({ label: `${name} · monthly`, used: Math.max(0, Math.min(100, 100 - finitePct(ind.remainingPercent))), resetAt: parseReset(ind.resetsAt), main: false });
    }
  }
  return windows.sort((a, b) => (b.main ? 1 : 0) - (a.main ? 1 : 0) || b.used - a.used);
}
async function codex(deps = {}) {
  const spawnFn = deps.spawn || spawn;
  const bin = deps.command || codexCommand();
  return new Promise((resolve, reject) => {
    // Strip agent-specific CODEX_HOME so the user's own ~/.codex login is used.
    const env = { ...process.env }; delete env.CODEX_HOME;
    const isCmd = os.platform() === 'win32' && /\.(cmd|bat)$/i.test(bin);
    const child = isCmd
      ? spawnFn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', bin, 'app-server'], { windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] })
      : spawnFn(bin, ['app-server'], { windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '', finished = false;
    const finish = (err, result) => { if (finished) return; finished = true; clearTimeout(timer); try { child.kill(); } catch {} err ? reject(err) : resolve(result); };
    const timer = setTimeout(() => finish(new Error('timeout')), 25000);
    child.on('error', e => finish(e)); child.on('exit', () => finish(new Error('exited'))); child.stderr.resume();
    child.stdin.on('error', () => {});
    const send = x => child.stdin.write(JSON.stringify(x) + '\n');
    child.stdout.on('data', chunk => {
      buf += chunk.toString(); if (buf.length > 2e6) return finish(new Error('oversized'));
      let i; while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1); let v; try { v = JSON.parse(line); } catch { continue; }
        if (v.id === 1) { if (v.error) return finish(Object.assign(new Error('initialize'), { rpcMessage: v.error.message })); send({ method: 'initialized' }); send({ id: 2, method: 'account/rateLimits/read' }); }
        if (v.id === 2) { if (v.error) return finish(Object.assign(new Error('limits'), { rpcMessage: v.error.message })); const windows = codexWindows(v.result); finish(null, { vendor: 'Codex', status: windows.length ? 'live' : 'unavailable', windows, sampledAt: Date.now() }); }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'sysmon', title: 'SysMon', version: '1.0.0' } } });
  });
}

/* ---------- Claude (T3: claude CLI stream-json get_usage, OAuth fallback) ---------- */

function claudeCommand(homeDir = home) {
  const paths = os.platform() === 'win32'
    ? [path.join(homeDir, '.local/bin/claude.exe'), path.join(homeDir, 'AppData/Roaming/npm/claude.cmd')]
    : [path.join(homeDir, '.local/bin/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude'];
  return paths.find(p => fs.existsSync(p)) || 'claude';
}
function claudeUsageWindows(rateLimits) {
  if (!rateLimits || typeof rateLimits !== 'object') return [];
  const windows = [];
  const seen = new Set();
  const push = (label, used, resetAt, main = false) => {
    const u = finitePct(used);
    if (u == null) return;
    const key = label.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    windows.push({ label, used: u, resetAt: parseReset(resetAt), ...(main ? { main: true } : {}) });
  };
  if (rateLimits.seven_day) push('seven day', rateLimits.seven_day.utilization, rateLimits.seven_day.resets_at, true);
  if (rateLimits.five_hour) push('five hour', rateLimits.five_hour.utilization, rateLimits.five_hour.resets_at, false);
  for (const entry of Array.isArray(rateLimits.model_scoped) ? rateLimits.model_scoped : []) {
    if (entry && typeof entry.display_name === 'string') push(`seven day ${entry.display_name.toLowerCase()}`, entry.utilization, entry.resets_at);
  }
  for (const [k, v] of Object.entries(rateLimits)) {
    if (!v || typeof v !== 'object' || k === 'five_hour' || k === 'seven_day' || k === 'extra_usage' || k === 'spend') continue;
    if (finitePct(v.utilization) != null) push(k.replaceAll('_', ' '), v.utilization, v.resets_at);
  }
  // Optional spend budget (matches T3 readSpendPercent)
  const spend = rateLimits.spend;
  let spendPct = null;
  if (spend?.enabled && spend.used?.currency && spend.used.currency === spend.limit?.currency && spend.used.exponent === spend.limit.exponent && spend.limit.amount_minor > 0) {
    spendPct = clampPct(100 * spend.used.amount_minor / spend.limit.amount_minor);
  } else if (rateLimits.extra_usage?.is_enabled === true) {
    const ex = rateLimits.extra_usage;
    spendPct = (ex.monthly_limit > 0 && Number.isFinite(ex.used_credits)) ? clampPct(100 * ex.used_credits / ex.monthly_limit) : finitePct(ex.utilization);
  }
  if (spendPct != null) push('monthly spend', spendPct, null);
  return windows;
}
function claudeCli(deps = {}) {
  const spawnFn = deps.spawn || spawn;
  const bin = deps.command || claudeCommand();
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_AUTO_CONNECT_IDE: '0', CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: '1' };
    delete env.CLAUDECODE;
    delete env.FORCE_CODE_TERMINAL;
    const args = ['--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--no-session-persistence', '--settings', JSON.stringify({ disableAllHooks: true }), '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: {} })];
    const isCmd = os.platform() === 'win32' && /\.(cmd|bat)$/i.test(bin);
    const child = isCmd
      ? spawnFn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', bin, ...args], { windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] })
      : spawnFn(bin, args, { windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '', finished = false, account = null;
    const finish = (err, result) => { if (finished) return; finished = true; clearTimeout(timer); try { child.kill(); } catch {} err ? reject(err) : resolve(result); };
    const timer = setTimeout(() => finish(new Error('timeout')), 25000);
    child.on('error', e => finish(e)); child.on('exit', () => finish(new Error('exited'))); child.stderr.resume();
    child.stdin.on('error', () => {});
    const send = x => child.stdin.write(JSON.stringify(x) + '\n');
    child.stdout.on('data', chunk => {
      buf += chunk.toString(); if (buf.length > 2e6) return finish(new Error('oversized'));
      let i; while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1); let v; try { v = JSON.parse(line); } catch { continue; }
        if (v.type !== 'control_response' || !v.response) continue;
        if (v.response.request_id === 'init-1') {
          if (v.response.subtype === 'error') return finish(Object.assign(new Error('initialize'), { rpcMessage: v.response.error }));
          account = v.response.response?.account || null;
          send({ type: 'control_request', request_id: 'usage-1', request: { subtype: 'get_usage', skip_behaviors: true } });
        } else if (v.response.request_id === 'usage-1') {
          if (v.response.subtype === 'error') return finish(Object.assign(new Error('usage'), { rpcMessage: v.response.error }));
          const resp = v.response.response || {};
          if (!resp.rate_limits_available || !resp.rate_limits) {
            if (!resp.subscription_type && !account?.email) return finish(null, auth('Claude', 'Open Claude Code to sign in'));
            return finish(null, { vendor: 'Claude', status: 'unavailable', message: 'Claude rate limits unavailable', windows: [] });
          }
          const windows = claudeUsageWindows(resp.rate_limits);
          return finish(null, {
            vendor: 'Claude',
            status: windows.length ? 'live' : 'unavailable',
            windows,
            ...(account?.email ? { account: account.email } : {}),
            ...(account?.subscriptionType ? { plan: account.subscriptionType } : {}),
            sampledAt: Date.now(),
          });
        }
      }
    });
    send({ type: 'control_request', request_id: 'init-1', request: { subtype: 'initialize' } });
  });
}
async function claudeOauth(deps = {}) {
  const read = deps.readJson || readJson;
  const fetcher = deps.fetchJson || fetchJson;
  let c = read(path.join(home, '.claude/.credentials.json'));
  if (!c && !deps.readJson && os.platform() === 'darwin') { try { c = JSON.parse(await command('/usr/bin/security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'])); } catch {} }
  const t = c?.claudeAiOauth;
  if (!t) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  if (!t.accessToken) return auth('Claude', 'Open Claude Code to sign in');
  if (Number.isFinite(t.expiresAt) && t.expiresAt <= Date.now()) return auth('Claude', 'Open Claude Code to renew sign-in');
  const r = await fetcher('https://api.anthropic.com/api/oauth/usage', t.accessToken, { 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'claude-code/2.1.332' });
  const windows = claudeUsageWindows(r);
  return { vendor: 'Claude', status: windows.length ? 'live' : 'unavailable', windows, sampledAt: Date.now() };
}
async function claude(deps = {}) {
  // Explicit OAuth stubs in unit tests run directly without spawning CLI.
  if ((deps.readJson || deps.fetchJson) && !deps.spawn && !deps.command) return claudeOauth(deps);
  try {
    return await claudeCli(deps);
  } catch (e) {
    if (deps.spawn || deps.command) throw e;
    return claudeOauth(deps);
  }
}

/* ---------- Grok (T3: ~/.grok/auth.json -> cli-chat-proxy.grok.com/v1/billing) ---------- */

const GROK_USAGE_URL = 'https://cli-chat-proxy.grok.com/v1/billing?format=credits';
function grokWindows(response) {
  const period = response?.config?.currentPeriod;
  const periodType = String(period?.type || '').replace(/^USAGE_PERIOD_TYPE_/, '');
  const isWeekly = periodType === 'WEEKLY', isMonthly = periodType === 'MONTHLY';
  const start = typeof period?.start === 'string' ? Date.parse(period.start) : NaN;
  const end = typeof period?.end === 'string' ? Date.parse(period.end) : NaN;
  let used = finitePct(response?.config?.creditUsagePercent);
  if (used == null && (isWeekly || isMonthly) && Number.isFinite(start) && Number.isFinite(end) && start < end) used = 0;
  if (used == null) return [];
  const label = isWeekly ? 'Grok · weekly' : isMonthly ? 'Grok · monthly' : 'Grok · subscription';
  return [{ label, used, resetAt: Number.isFinite(end) ? end : null, main: true }];
}
async function grok(deps = {}) {
  const read = deps.readJson || readJson;
  const fetcher = deps.fetchJson || fetchJson;
  const env = deps.env || process.env;
  if (env.XAI_API_KEY?.trim()) return { vendor: 'Grok', status: 'unavailable', message: 'API key mode (no subscription limits)', windows: [] };
  const grokHome = env.GROK_HOME?.trim() || path.join(home, '.grok');
  let creds = null;
  if (env.GROK_AUTH?.trim()) { try { creds = JSON.parse(env.GROK_AUTH); } catch {} }
  if (!creds) creds = read(path.join(grokHome, 'auth.json'));
  const cred = creds?.['https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828'] || creds?.['https://accounts.x.ai/sign-in'];
  if (!cred || cred.auth_mode === 'api_key' || !cred.key?.trim()) return auth('Grok', 'Run grok login to sign in');
  try {
    const r = await fetcher(GROK_USAGE_URL, cred.key.trim());
    const windows = grokWindows(r);
    return { vendor: 'Grok', status: windows.length ? 'live' : 'unavailable', windows, ...(cred.email ? { account: cred.email } : {}), sampledAt: Date.now() };
  } catch (e) {
    if (e.status === 403 && String(e.body || '').includes('WKE=privacy-mode:')) {
      return { vendor: 'Grok', status: 'unavailable', message: 'Switch xAI account to Privacy Mode to show limits', windows: [] };
    }
    throw e;
  }
}

/* ---------- Antigravity (T3: antigravityUsageLimits.ts) ---------- */

const AG_DAILY = 'https://daily-cloudcode-pa.googleapis.com';
const AG_PROD = 'https://cloudcode-pa.googleapis.com';
const AG_WINDOW_MINS = { '5h': 300, weekly: 10080 };
function decodeGoKeyring(raw) {
  const s = String(raw || '').trim();
  if (s.startsWith('go-keyring-base64:')) return Buffer.from(s.slice(18), 'base64').toString('utf8');
  if (s.startsWith('go-keyring-encoded:')) return Buffer.from(s.slice(19), 'hex').toString('utf8');
  return s;
}
function antigravitySummaryWindows(summary, requestedAt = Date.now()) {
  const windows = new Map();
  const groups = summary?.groups?.some(g => g.buckets?.length) ? summary.groups : [{ buckets: summary?.buckets }];
  for (const group of groups || []) {
    for (const b of group?.buckets || []) {
      if (!b || b.disabled || !b.bucketId) continue;
      if (typeof b.remainingFraction !== 'number' || !Number.isFinite(b.remainingFraction)) continue;
      const family = b.bucketId.startsWith('gemini-argon-') ? group.displayName?.trim() || 'Gemini Argon'
        : b.bucketId.startsWith('gemini-carbon-') ? group.displayName?.trim() || 'Gemini Carbon'
        : b.bucketId.startsWith('gemini-') ? 'Gemini'
        : b.bucketId.startsWith('3p-') ? 'Claude & GPT'
        : group.displayName?.trim() || b.bucketId;
      const weekly = b.window === 'weekly';
      const session = b.window === '5h';
      const mins = AG_WINDOW_MINS[b.window || ''];
      let resetTime = b.resetTime;
      if (b.remainingFraction === 1 && b.description === undefined && mins !== undefined && Math.abs(Date.parse(b.resetTime || '') - requestedAt - mins * 6e4) <= 6e4) resetTime = null;
      const used = Math.max(0, Math.min(100, (1 - Math.max(0, Math.min(1, b.remainingFraction))) * 100));
      const label = `${family} · ${weekly ? 'weekly' : session ? '5h' : (b.displayName?.trim() || 'quota')}`;
      if (!windows.has(b.bucketId)) windows.set(b.bucketId, { label, used, resetAt: parseReset(resetTime), main: b.bucketId === 'gemini-weekly' });
    }
  }
  return [...windows.values()];
}
function antigravityModelWindows(models) {
  const windows = new Map();
  for (const [modelId, model] of Object.entries(models?.models || {})) {
    const family = model?.modelProvider === 'MODEL_PROVIDER_GOOGLE' || modelId.startsWith('gemini-') ? 'Gemini'
      : model?.modelProvider === 'MODEL_PROVIDER_ANTHROPIC' || modelId.startsWith('claude-') ? 'Claude'
      : model?.modelProvider === 'MODEL_PROVIDER_OPENAI' || modelId.startsWith('gpt-') ? 'GPT' : null;
    if (!family) continue;
    for (const [suffix, quota] of [['quota', model.quotaInfo], ['weekly', model.weeklyQuotaInfo]]) {
      if (!quota || typeof quota.remainingFraction !== 'number' || !Number.isFinite(quota.remainingFraction)) continue;
      const key = `${family.toLowerCase()}-${suffix}`;
      const used = Math.max(0, Math.min(100, (1 - Math.max(0, Math.min(1, quota.remainingFraction))) * 100));
      const next = { label: `${family} · ${suffix === 'weekly' ? 'weekly' : 'quota'}`, used, resetAt: parseReset(quota.resetTime), main: key === 'gemini-weekly' };
      const prev = windows.get(key);
      if (!prev || next.used > prev.used) windows.set(key, next);
    }
  }
  return [...windows.values()];
}
let agTokenCache = null;
function findAntigravityProfiles(rootDir) {
  try { return fs.readdirSync(rootDir).map(d => path.join(rootDir, d)).filter(p => fs.statSync(p).isDirectory()); } catch { return []; }
}
async function antigravity(deps = {}) {
  const read = deps.readJson || readJson;
  const poster = deps.postJson || postJson;
  const agRoot = deps.rootDir || path.join(home, '.t3/userdata/providers/antigravity');
  const profiles = deps.profiles || findAntigravityProfiles(agRoot);
  let authMethod = 'oauth-personal', accessToken = null, projectId = null, email = null;
  for (const dir of profiles) {
    const modes = read(path.join(dir, 't3-runtime-modes.json'));
    if (modes?.authMethod) authMethod = modes.authMethod;
    const acpToken = read(path.join(dir, 'antigravity-acp/acp_token.json'));
    if (acpToken?.client_id && acpToken?.client_secret && acpToken?.refresh_token) {
      projectId = acpToken.project_id || null;
      const fp = `${acpToken.client_id}\0${acpToken.refresh_token}\0${projectId || ''}`;
      if (agTokenCache && agTokenCache.fp === fp && agTokenCache.expiresAt > Date.now() + 60000) {
        accessToken = agTokenCache.accessToken;
      } else {
        const form = new URLSearchParams({ client_id: acpToken.client_id, client_secret: acpToken.client_secret, refresh_token: acpToken.refresh_token, grant_type: 'refresh_token' });
        const tok = deps.refreshToken ? await deps.refreshToken(acpToken) : await (async () => {
          const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form, signal: AbortSignal.timeout(10000) });
          if (!r.ok) { const e = new Error('refresh'); e.status = r.status; throw e; }
          return r.json();
        })();
        accessToken = tok.access_token;
        agTokenCache = { fp, accessToken, expiresAt: Date.now() + (Number(tok.expires_in) || 3600) * 1000 };
      }
      break;
    }
    const cliFile = read(path.join(dir, 'antigravity-acp/antigravity-oauth-token'));
    if (cliFile?.token?.access_token) {
      if (cliFile.token.expiry && Date.parse(cliFile.token.expiry) <= Date.now() + 60000) return auth('Antigravity', 'Start an Antigravity turn to renew sign-in');
      accessToken = cliFile.token.access_token;
      email = cliFile.id_token_email || null;
      break;
    }
  }
  if (!accessToken) {
    let raw = null;
    if (deps.readKeyring) raw = await deps.readKeyring();
    else if (os.platform() === 'darwin') { try { raw = await command('/usr/bin/security', ['find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w']); } catch {} }
    if (raw) {
      let parsed = null; try { parsed = JSON.parse(decodeGoKeyring(raw)); } catch {}
      if (parsed?.token?.access_token) {
        if (parsed.token.expiry && Date.parse(parsed.token.expiry) <= Date.now() + 60000) return auth('Antigravity', 'Start an Antigravity turn to renew sign-in');
        accessToken = parsed.token.access_token;
        email = parsed.id_token_email || null;
      }
    }
  }
  if (!accessToken) return auth('Antigravity', 'Sign in with Google in Antigravity');
  const endpoints = authMethod === 'oauth-business' ? [AG_PROD, AG_DAILY] : [AG_DAILY, AG_PROD];
  const headers = { Authorization: `Bearer ${accessToken}`, 'User-Agent': `antigravity/hub/2.24.0 (aidev_client; os_type=${process.platform}; arch=${process.arch}; cl=963137146)` };
  const body = projectId ? { project: projectId } : {};
  const fetchOp = async (op, parse) => {
    const results = await Promise.all(endpoints.map(async ep => {
      const requestedAt = Date.now();
      try { return parse(await poster(`${ep}/v1internal:${op}`, body, headers), requestedAt); } catch { return []; }
    }));
    const seen = new Map();
    for (const w of results.flat()) if (!seen.has(w.label)) seen.set(w.label, w);
    return [...seen.values()];
  };
  let windows = await fetchOp('retrieveUserQuotaSummary', antigravitySummaryWindows);
  if (!windows.length) windows = await fetchOp('fetchAvailableModels', r => antigravityModelWindows(r));
  return { vendor: 'Antigravity', status: windows.length ? 'live' : 'unavailable', windows, ...(email ? { account: email } : {}), sampledAt: Date.now() };
}

/* ---------- Kimi (api.kimi.com/coding/v1/usages) ---------- */

function kimiWindows(r) {
  const out = [];
  for (const x of r?.limits || []) {
    const d = x?.detail || x;
    const q = quotaUsed(d);
    if (!q) continue;
    const unit = String(x.window?.timeUnit || '').replace(/^TIME_UNIT_/, '').toLowerCase();
    const dur = Number(x.window?.duration);
    const durLabel = x.window ? (unit.startsWith('min') && dur >= 60 && dur % 60 === 0 ? `${dur / 60}h` : `${dur} ${unit || 'window'}`) : 'Limit';
    out.push({ label: x.name || x.title || durLabel, used: q.usedPct, resetAt: parseReset(d.resetTime || d.resetAt || d.reset_at) });
  }
  const u = r?.usage;
  if (u) {
    const q = quotaUsed(u);
    if (q) out.push({ label: 'Kimi · weekly', used: q.usedPct, resetAt: parseReset(u.resetTime), main: true });
  }
  for (const [key, v] of Object.entries(r?.usages || {})) {
    const raw = v?.used_ratio;
    if (raw == null || raw === '' || typeof raw === 'boolean') continue;
    const ratio = Number(raw);
    if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) continue;
    out.push({ label: key.replace(/^limit_/, ''), used: ratio * 100, resetAt: parseReset(v.reset_time) });
  }
  const byLabel = new Map();
  for (const w of out) {
    if (!Number.isFinite(w.used)) continue;
    const prev = byLabel.get(w.label);
    if (!prev || w.used > prev.used) byLabel.set(w.label, w);
  }
  return [...byLabel.values()];
}
function kimiToken() {
  if (process.env.KIMI_API_KEY) return { token: process.env.KIMI_API_KEY, via: 'env' };
  try { const t = fs.readFileSync(path.join(home, '.kimix/token'), 'utf8').trim(); if (t) return { token: t, via: 'kimix' }; } catch {}
  return null;
}
async function kimi(deps = {}) {
  const read = deps.readJson || readJson;
  const fetcher = deps.fetchJson || fetchJson;
  const tokenFor = deps.tokenFor || kimiToken;
  const readFile = deps.readFile || (p => fs.readFileSync(p, 'utf8'));
  let token = null, expired = false;
  for (const dir of ['.kimi-code', '.kimi']) { const c = read(path.join(home, dir, 'credentials/kimi-code.json')); if (c?.access_token) { if (c.expires_at && c.expires_at * 1000 <= Date.now()) { expired = true; continue; } token = c.access_token; break; } }
  if (!token) { const k = tokenFor(); if (k) token = k.token; }
  if (!token) {
    for (const dir of ['.kimi-code', '.kimi']) { try { const text = readFile(path.join(home, dir, 'config.toml')); const block = text.match(/\[providers\.[^\]]+\][\s\S]*?base_url\s*=\s*"https:\/\/api\.kimi\.com\/coding\/v1"[\s\S]*?(?=\n\[|$)/); token = block?.[0].match(/api_key\s*=\s*"([^"\n]+)"/)?.[1]; if (token) break; } catch {} }
  }
  if (!token && expired) return auth('Kimi', 'Open Kimi CLI to renew sign-in');
  if (!token) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  const base = 'https://api.kimi.com/coding/v1';
  const [quota, profile] = await Promise.all([
    fetcher(base + '/usages', token),
    fetcher(base + '/me', token).catch(() => null),
  ]);
  const windows = kimiWindows(quota);
  const user = profile?.data ?? profile;
  const email = typeof user?.email === 'string' ? user.email.trim().toLowerCase() : '';
  const id = user?.global_id || user?.user_id;
  const identity = email && typeof id === 'string' && id
    ? createHash('sha256').update(JSON.stringify(['kimi', id, email])).digest('hex')
    : undefined;
  return { vendor: 'Kimi', status: windows.length ? 'live' : 'unavailable', windows, sampledAt: Date.now(), identity };
}

/* ---------- GLM / Z.ai (T3 claude-glm provider -> api.z.ai/api/monitor/usage/quota/limit) ---------- */

const ZAI_QUOTA_URL = 'https://api.z.ai/api/monitor/usage/quota/limit';
function glmWindows(r) {
  const list = r?.data?.limits;
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    let used = finitePct(item.percentage);
    if (used == null) {
      const q = quotaUsed({ limit: item.usage, used: item.currentValue, remaining: item.remaining });
      if (q) used = q.usedPct;
    }
    if (used == null) continue;
    const n = Number(item.number) || 1;
    let label = 'GLM';
    let main = false;
    if (item.unit === 6) { label = n === 1 ? 'GLM · weekly' : `GLM · ${n}w`; main = n === 1; }
    else if (item.unit === 3) label = `${n}h`;
    else if (item.unit === 5) label = `${n}d`;
    else if (item.unit === 7) label = n === 1 ? 'GLM · monthly' : `GLM · ${n}mo`;
    else if (item.type) label = String(item.type).toLowerCase().replaceAll('_', ' ');
    out.push({ label, used, resetAt: parseReset(item.nextResetTime), main });
  }
  return out;
}
async function glm(deps = {}) {
  const read = deps.readJson || readJson;
  const fetcher = deps.fetchJson || fetchJson;
  const env = deps.env || process.env;
  let token = env.ZAI_CODING_PLAN_API_KEY?.trim() || null;
  if (!token) {
    const s = read(path.join(home, '.claude-glm/settings.json'));
    token = s?.env?.ANTHROPIC_AUTH_TOKEN?.trim() || null;
    if (!token && s?.apiKeyHelper) {
      try {
        token = deps.runHelper ? await deps.runHelper(s.apiKeyHelper) : await command('/bin/sh', ['-c', s.apiKeyHelper], { timeout: 5000 });
      } catch {}
    }
  }
  if (!token) return auth('GLM', 'Configure Z.ai key in ~/.claude-glm');
  const r = await fetcher(ZAI_QUOTA_URL, null, { Authorization: token });
  const windows = glmWindows(r);
  return { vendor: 'GLM', status: windows.length ? 'live' : 'unavailable', windows, ...(r?.data?.level ? { plan: r.data.level } : {}), sampledAt: Date.now() };
}

/* ---------- Muse Code (T3: muse serve MSP usage/refresh + account/read) ---------- */

function museCommand(homeDir = home) {
  const paths = os.platform() === 'win32'
    ? [path.join(homeDir, '.local/bin/muse.exe')]
    : [path.join(homeDir, '.local/bin/muse'), '/opt/homebrew/bin/muse', '/usr/local/bin/muse'];
  return paths.find(p => fs.existsSync(p)) || 'muse';
}
function museWindows(usage) {
  if (!usage || typeof usage !== 'object') return [];
  const out = [];
  const weeklyUsed = clampPct(usage.weekly?.usedPercent);
  if (weeklyUsed != null) out.push({ label: 'Muse · weekly', used: weeklyUsed, resetAt: parseReset(usage.weekly?.resetsAtMs), main: true });
  const winUsed = clampPct(usage.window?.usedPercent);
  if (winUsed != null) {
    const span = formatSpan(usage.window?.windowDurationMins) || '5h';
    out.push({ label: span, used: winUsed, resetAt: parseReset(usage.window?.resetsAtMs), main: false });
  }
  return out;
}
async function muse(deps = {}) {
  const spawnFn = deps.spawn || spawn;
  const bin = deps.command || museCommand();
  return new Promise((resolve, reject) => {
    const env = {};
    for (const [k, v] of Object.entries(process.env)) if (k.toUpperCase() !== 'META_API_KEY') env[k] = v;
    env.MUSE_NO_AUTO_UPDATE = '1';
    const child = spawnFn(bin, ['serve', '--disable-shell', '--disable-write', '--no-session-log'], { windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '', finished = false, usageResp = null, accountResp = null, readFallbackSent = false;
    const finish = (err, result) => { if (finished) return; finished = true; clearTimeout(timer); try { child.kill(); } catch {} err ? reject(err) : resolve(result); };
    const timer = setTimeout(() => finish(new Error('timeout')), 15000);
    child.on('error', e => finish(e)); child.on('exit', () => finish(new Error('exited'))); child.stderr.resume();
    child.stdin.on('error', () => {});
    const send = x => child.stdin.write(JSON.stringify(x) + '\n');
    const tryComplete = () => {
      if (!usageResp || !accountResp) return;
      const acct = accountResp.result || {};
      const acctLabel = acct.label || null;
      if (acct.state === 'loggedOut') return finish(null, auth('Muse', 'Run muse login to sign in'));
      if (usageResp.error) {
        const kind = usageResp.error?.data?.kind;
        if (kind === 'usageRefreshUnavailable') return finish(null, auth('Muse', 'Run muse login to sign in'));
        return finish(null, { vendor: 'Muse', status: 'unavailable', message: usageResp.error.message || 'Muse usage unavailable', ...(acctLabel ? { account: acctLabel } : {}), windows: [] });
      }
      const res = usageResp.result || {};
      const windows = museWindows(res.usage);
      if (windows.length) {
        return finish(null, { vendor: 'Muse', status: 'live', windows, ...(acctLabel ? { account: acctLabel } : {}), ...(res.tierName || res.usage?.tier ? { plan: res.tierName || res.usage.tier } : {}), sampledAt: Date.now() });
      }
      const msg = res.subscriptionActive === false ? 'No active subscription' : 'No usage data yet';
      return finish(null, { vendor: 'Muse', status: 'unavailable', message: msg, ...(acctLabel ? { account: acctLabel } : {}), windows: [] });
    };
    child.stdout.on('data', chunk => {
      buf += chunk.toString(); if (buf.length > 2e6) return finish(new Error('oversized'));
      let i; while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1); let v; try { v = JSON.parse(line); } catch { continue; }
        if (v.id === 1) {
          if (v.error) return finish(Object.assign(new Error('initialize'), { rpcMessage: v.error.message }));
          send({ jsonrpc: '2.0', method: 'initialized', params: {} });
          send({ jsonrpc: '2.0', id: 2, method: 'usage/refresh', params: {} });
          send({ jsonrpc: '2.0', id: 3, method: 'account/read', params: {} });
        } else if (v.id === 2) {
          if ((v.error?.data?.kind === 'experimentalRequired' || v.error?.data?.kind === 'usageRefreshRateLimited') && !readFallbackSent) {
            readFallbackSent = true;
            send({ jsonrpc: '2.0', id: 4, method: 'usage/read', params: {} });
          } else { usageResp = v; tryComplete(); }
        } else if (v.id === 4) {
          usageResp = v; tryComplete();
        } else if (v.id === 3) {
          accountResp = v; tryComplete();
        }
      }
    });
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'sysmon', title: 'SysMon', version: '1.0.0' }, capabilities: { experimentalApi: true, requestedCapabilities: [] } } });
  });
}

const ALL_PROVIDERS = [
  ['Codex', codex],
  ['Claude', claude],
  ['Antigravity', antigravity],
  ['Grok', grok],
  ['Kimi', kimi],
  ['GLM', glm],
  ['Muse', muse],
];

async function accounts(deps = {}, vendors = null) {
  const wanted = Array.isArray(vendors) && vendors.length ? new Set(vendors.map(v => String(v).toLowerCase())) : null;
  const list = wanted ? ALL_PROVIDERS.filter(([name]) => wanted.has(name.toLowerCase())) : ALL_PROVIDERS;
  return Promise.all(list.map(async ([vendor, f]) => {
    try { return await f(deps[vendor.toLowerCase()] || {}); }
    catch (e) {
      if (isAuthError(e)) return auth(vendor, vendor === 'Codex' ? 'Open Codex and sign in again' : 'Open the CLI and sign in again');
      return { vendor, status: 'unavailable', message: safeError(e), retryAfter: e.status === 429 ? Math.max(300, Number(e.retryAfter) || 0) : null, windows: [] };
    }
  }));
}

async function run(mode) {
  if (mode === 'machine') return machine();
  if (mode === 'accounts') return accounts();
  if (String(mode || '').startsWith('accounts:')) return accounts({}, String(mode).slice(9).split(',').filter(Boolean));
  return { machine: await machine(), accounts: await accounts() };
}

module.exports = {
  machine, accounts, run, linuxDistro,
  parseNvidia, parseIoreg, parseMacVram, rc6Busy,
  kimiWindows, codexWindows, claudeUsageWindows, grokWindows, antigravitySummaryWindows, antigravityModelWindows, glmWindows, museWindows, decodeGoKeyring,
  codex, claude, claudeCli, claudeOauth, grok, antigravity, kimi, glm, muse,
};
if (require.main === module) run(process.argv[2] || 'all').then(x => process.stdout.write(JSON.stringify(x) + '\n')).catch(() => { process.stdout.write(JSON.stringify({ status: 'unavailable' }) + '\n'); process.exitCode = 1; });
