'use strict';
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const DEFAULT_URL = 'http://127.0.0.1:7740';

function connection(input = {}) {
  const url = new URL(input.url || DEFAULT_URL);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname)))) {
    throw new Error('Enter an HTTPS server address or a local HTTP address');
  }
  const pin = String(input.pin || '').replaceAll(':', '').toLowerCase();
  if (pin && (!/^[a-f0-9]{64}$/.test(pin) || url.protocol !== 'https:')) throw new Error('Invalid certificate fingerprint');
  return { url: url.origin, pin, token: String(input.token || '').trim() };
}

function pinnedAgent(pin) {
  const agent = new https.Agent({ keepAlive: false });
  agent.createConnection = (options, callback) => {
    const socket = tls.connect({ ...options, rejectUnauthorized: false });
    const onError = error => callback(error);
    socket.once('error', onError);
    socket.once('secureConnect', () => {
      socket.removeListener('error', onError);
      const certificate = socket.getPeerCertificate();
      const now = Date.now();
      if (certificate.fingerprint256?.replaceAll(':', '').toLowerCase() === pin &&
          Date.parse(certificate.valid_from) <= now && Date.parse(certificate.valid_to) >= now) callback(null, socket);
      else {
        socket.destroy();
        callback(new Error('Certificate fingerprint does not match'));
      }
    });
  };
  return agent;
}

function request(config, route, body) {
  const url = new URL('/v1/' + route, config.url);
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(url, {
      method: payload ? 'POST' : 'GET',
      agent: config.pin ? pinnedAgent(config.pin) : undefined,
      headers: {
        ...(config.token ? { Authorization: 'Bearer ' + config.token } : {}),
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
      signal: AbortSignal.timeout(5000),
    }, res => {
      let size = 0;
      const chunks = [];
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) req.destroy(new Error('SysMon response is too large'));
        else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString());
          if (res.statusCode !== 200) reject(new Error(data.error || 'SysMon rejected this request'));
          else resolve(data);
        } catch { reject(new Error('Invalid SysMon response')); }
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function decodeConnection(code) {
  try { return connection(JSON.parse(Buffer.from(String(code).trim(), 'base64url').toString('utf8'))); }
  catch { throw new Error('Invalid SysMon connection code'); }
}

module.exports = { request, connection, decodeConnection, DEFAULT_URL, LOOPBACK };
