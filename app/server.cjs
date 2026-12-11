'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const https = require('node:https');
const { X509Certificate, timingSafeEqual } = require('node:crypto');
const { Monitor, hosts, detectLocalId } = require('./monitor.cjs');
const { AccountConfig } = require('./accounts.cjs');
const { T3Usage } = require('./t3-usage.cjs');
const { connection, LOOPBACK } = require('./dashboard-client.cjs');
const { loadOrCreateToken, defaultTokenFile } = require('./mcp/token.cjs');
const { saveSettings } = require('./settings.cjs');
const { endpoint, endpointUrl, networkPolicy, publishServer } = require('./dashboard-discovery.cjs');

const MAX_CHANGE_BYTES = 4096;
const DASHBOARD_PORT = 7740;
const dashboardFile = userData => path.join(userData, 'dashboard-connection.json');

function json(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

async function readChange(req) {
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > MAX_CHANGE_BYTES) return null;
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); } catch { return null; }
}

function dashboardSnapshot(monitor) {
  return {
    ...monitor.state,
    machines: monitor.state.machines.map(({ ssh, fallback, localPort, machineReader, ...machine }) => machine),
    ...(monitor.state.usage && !monitor.config.t3Enabled ? { usage: null } : {}),
    service: {
      collecting: monitor.config.collecting,
      t3Status: monitor.config.t3Enabled ? monitor.t3Status : 'disabled',
    },
  };
}

function dashboardHandler(monitor, token, allowNetwork) {
  const expected = Buffer.from('Bearer ' + token);
  let lastRefresh = 0;
  return async (req, res) => {
    if (req.headers.origin !== undefined) return json(res, 403, { error: 'Browser origins are not allowed' });
    const presented = Buffer.from(req.headers.authorization || '');
    const authorized = presented.length === expected.length && timingSafeEqual(presented, expected);
    if (!authorized && !allowNetwork(req.socket)) {
      return json(res, 401, { error: 'This network cannot access the SysMon dashboard' });
    }
    if (req.url === '/v1/snapshot' && req.method === 'GET') return json(res, 200, dashboardSnapshot(monitor));
    if (req.url === '/v1/accounts' && req.method === 'GET') return json(res, 200, monitor.describeAccounts());
    if (req.url === '/v1/accounts' && req.method === 'POST') {
      if (req.headers['content-type'] !== 'application/json') return json(res, 415, { error: 'Expected JSON' });
      if (Number(req.headers['content-length']) > MAX_CHANGE_BYTES) return json(res, 413, { error: 'Change is too large' });
      const change = await readChange(req);
      if (!change || typeof change !== 'object' || Array.isArray(change)) return json(res, 400, { error: 'Invalid account change' });
      try { return json(res, 200, monitor.changeAccounts(change)); }
      catch (error) {
        if (error.code) return json(res, 500, { error: 'Could not save SysMon settings' });
        return json(res, 400, { error: error.message });
      }
    }
    if (req.url === '/v1/refresh' && req.method === 'POST') {
      const now = Date.now();
      if (now - lastRefresh < 15000) return json(res, 429, { error: 'Give the collectors 15 seconds between refreshes' });
      lastRefresh = now;
      monitor.refresh();
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: 'Unknown SysMon endpoint' });
  };
}

async function startDashboard({ monitor, token, host = '127.0.0.1', port = DASHBOARD_PORT, tls, publicUrl, networkCidrs, identity }) {
  if (!tls && !LOOPBACK.has(host)) throw new Error('LAN dashboard access requires a TLS certificate');
  const handle = dashboardHandler(monitor, token, networkPolicy(networkCidrs));
  const listener = (req, res) => handle(req, res).catch(() => {
    if (!res.headersSent && !res.destroyed) json(res, 500, { error: 'SysMon request failed' });
    else res.end();
  });
  const server = tls ? https.createServer(tls, listener) : http.createServer(listener);
  server.requestTimeout = 10000;
  server.headersTimeout = 8000;
  server.maxConnections = 32;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  try {
    const { port: assignedPort } = server.address();
    const pin = tls ? new X509Certificate(tls.cert).fingerprint256.replaceAll(':', '').toLowerCase() : '';
    const protocol = tls ? 'https' : 'http';
    const local = connection({ url: protocol + '://127.0.0.1:' + assignedPort, token, pin });
    const publicAddress = publicUrl && new URL(publicUrl);
    const shared = publicAddress && networkCidrs
      ? endpoint({ ...identity, ip: publicAddress.hostname, port: assignedPort, pin }) : null;
    if (publicAddress && networkCidrs && (!shared || publicAddress.protocol !== 'https:' ||
        (Number(publicAddress.port) || 443) !== shared.port || publicAddress.pathname !== '/' ||
        publicAddress.search || publicAddress.hash || publicAddress.username || publicAddress.password)) {
      throw new Error('The advertised dashboard URL must be its HTTPS IPv4 address and listening port');
    }
    return {
      local, shared,
      stop: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }),
    };
  } catch (error) {
    server.close();
    throw error;
  }
}

async function startService({ userData, host, port, tls, publicUrl, networkCidrs, t3, mcp, log = () => {} }) {
  const monitor = new Monitor({
    log, accountConfig: new AccountConfig(path.join(userData, 'accounts.json'), hosts),
    t3: t3 === false ? null : t3 || new T3Usage({ host: detectLocalId() || 'local' }),
  });
  const token = loadOrCreateToken(path.join(userData, 'dashboard-token'));
  const descriptor = dashboardFile(userData);
  const identity = {
    id: loadOrCreateToken(path.join(userData, 'dashboard-id')),
    name: 'SysMon · ' + os.hostname().split('.')[0].slice(0, 48),
  };
  const dashboard = await startDashboard({ monitor, token, host, port, tls, publicUrl, networkCidrs, identity });
  let mcpHandle;
  let stopDiscovery;
  try {
    if (mcp !== false) mcpHandle = await require('./mcp/index.cjs').start({ monitor, userData, log, ...mcp });
    saveSettings(descriptor, { local: dashboard.local, shared: dashboard.shared, mcp: mcpHandle?.endpoint() ?? null });
    if (dashboard.shared) stopDiscovery = publishServer(dashboard.shared, log);
    monitor.start();
  } catch (error) {
    await Promise.allSettled([dashboard.stop(), mcpHandle?.stop(), stopDiscovery?.()]);
    throw error;
  }
  return {
    monitor, dashboard, mcpHandle,
    stop: async () => {
      monitor.stop();
      try {
        const active = JSON.parse(fs.readFileSync(descriptor, 'utf8'));
        if (active.local.url === dashboard.local.url) fs.rmSync(descriptor);
      } catch {}
      await Promise.allSettled([dashboard.stop(), mcpHandle?.stop(), stopDiscovery?.()]);
    },
  };
}

async function main() {
  const env = process.env;
  const userData = env.SYSMON_USERDATA || path.dirname(defaultTokenFile());
  const tls = env.SYSMON_DASHBOARD_CERT && env.SYSMON_DASHBOARD_KEY ? {
    cert: fs.readFileSync(env.SYSMON_DASHBOARD_CERT), key: fs.readFileSync(env.SYSMON_DASHBOARD_KEY),
  } : undefined;
  const log = message => console.log('[sysmon] ' + message);
  const service = await startService({
    userData, host: env.SYSMON_DASHBOARD_HOST, port: env.SYSMON_DASHBOARD_PORT ? Number(env.SYSMON_DASHBOARD_PORT) : DASHBOARD_PORT,
    tls, publicUrl: env.SYSMON_DASHBOARD_PUBLIC_URL, networkCidrs: env.SYSMON_DASHBOARD_NETWORK_CIDRS, log,
    mcp: env.SYSMON_MCP === '0' ? false : { port: Number(env.SYSMON_MCP_PORT) || 7738 },
  });
  const address = service.dashboard.shared ? endpointUrl(service.dashboard.shared) : service.dashboard.local.url;
  log('Dashboard listening at ' + address);
  function stop() { service.stop().then(() => process.exit(0)); }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

if (require.main === module) main().catch(error => {
  console.error('[sysmon] Server failed to start: ' + (error.code || error.message));
  process.exitCode = 1;
});
module.exports = { startService, startDashboard, dashboardFile, dashboardSnapshot };
