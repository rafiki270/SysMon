'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { endpointUrl, serviceEndpoint, networkPolicy } = require('../app/dashboard-discovery.cjs');
const { DesktopDashboard } = require('../app/desktop-dashboard.cjs');

const id = 'server_' + 'a'.repeat(36);
const pin = 'a'.repeat(64);
const advertised = {
  name: 'SysMon · dictator', host: 'dictator.local', port: 7740,
  txt: { v: '1', id, ip: '192.168.1.229', pin },
};

test('the dashboard advertises HTTPS by IP and requires explicit network access', () => {
  const server = serviceEndpoint(advertised);
  assert.equal(endpointUrl(server), 'https://192.168.1.229:7740');
  assert.equal(serviceEndpoint({ ...advertised, txt: { ...advertised.txt, ip: 'dictator.local' } }), null);
  assert.equal(serviceEndpoint({ ...advertised, txt: { ...advertised.txt, v: '2' } }), null);
  const allow = networkPolicy('192.168.1.0/24, 10.1.4.3/32');
  assert.equal(allow({ encrypted: true, remoteAddress: '::ffff:192.168.1.9' }), true);
  assert.equal(allow({ encrypted: true, remoteAddress: '10.1.4.3' }), true);
  assert.equal(allow({ encrypted: true, remoteAddress: '10.1.4.4' }), false);
  assert.equal(allow({ encrypted: false, remoteAddress: '192.168.1.9' }), false);
  assert.equal(networkPolicy('')({ encrypted: true, remoteAddress: '192.168.1.9' }), false);
  assert.throws(() => networkPolicy('0.0.0.0/0'));
});

test('desktop auto-selects a sole server and reconnects by its saved IP without mDNS', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sysmon-discovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const open = () => new DesktopDashboard({ userData: dir, onUpdate() {} });
  const a = serviceEndpoint(advertised);
  const b = { ...a, id: 'server_' + 'b'.repeat(36), ip: '192.168.1.182' };
  const first = open();
  first.services = [a];
  first.choose();
  assert.equal(first.selected(), null);
  first.discoveryReady = true;
  first.services = [a, b];
  first.choose();
  assert.equal(first.selected(), null);
  first.services = [a];
  first.choose();
  const second = open();
  second.discoveryReady = true;
  assert.equal(second.selected().url, 'https://192.168.1.229:7740');
  assert.equal(second.info().services[0].discovered, false);
  second.services = [{ ...a, ip: '192.168.1.230' }, b];
  second.choose();
  assert.equal(open().selected().url, 'https://192.168.1.230:7740');
});
