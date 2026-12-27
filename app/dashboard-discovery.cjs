'use strict';
const net = require('node:net');
const { Bonjour } = require('bonjour-service');
const { serviceHost } = require('./mdns-host.cjs');

const TYPE = 'sysmon-board';
const PIN = /^[a-f0-9]{64}$/;
const ID = /^[a-zA-Z0-9_-]{32,128}$/;

function endpoint(input) {
  const { id, name, ip, port, pin } = input || {};
  if (!ID.test(id) || typeof name !== 'string' || !name.trim() || !net.isIPv4(ip) ||
      !Number.isInteger(port) || port < 1 || port > 65535 || !PIN.test(pin)) return null;
  return { id, name: name.trim().slice(0, 80), ip, port, pin };
}

const endpointKey = server => server.id + ':' + server.pin;
const endpointUrl = server => 'https://' + server.ip + ':' + server.port;

function serviceEndpoint(service) {
  if (service.txt?.v !== '1') return null;
  const ip = [service.txt.ip, ...(service.addresses || [])].find(value => net.isIPv4(value));
  return endpoint({ id: service.txt.id, name: service.name, ip, port: service.port, pin: service.txt.pin });
}

function dashboardConfig(server, hostname) {
  return {
    name: server.name, host: serviceHost('board', hostname), type: TYPE, protocol: 'tcp', port: server.port,
    disableIPv6: true,
    txt: { v: '1', id: server.id, ip: server.ip, pin: server.pin },
  };
}

function publishServer(server, log = () => {}) {
  let bonjour;
  const stop = () => new Promise(resolve => {
    const instance = bonjour;
    bonjour = null;
    if (!instance) return resolve();
    const timer = setTimeout(resolve, 1000);
    timer.unref();
    instance.unpublishAll(() => instance.destroy(() => { clearTimeout(timer); resolve(); }));
  });
  const onError = () => {
    log('SysMon dashboard discovery is unavailable');
    stop().catch(() => {});
  };
  try {
    bonjour = new Bonjour({}, onError);
    const service = bonjour.publish(dashboardConfig(server));
    service.on('error', onError);
  } catch { onError(); }
  return stop;
}

function browseServers(onChange) {
  const services = new Map();
  let browser, bonjour;
  const changed = () => onChange([...services.values()]);
  const stop = () => {
    browser?.stop();
    browser = null;
    const instance = bonjour;
    bonjour = null;
    instance?.destroy();
  };
  try {
    bonjour = new Bonjour({}, () => { stop(); services.clear(); changed(); });
    browser = bonjour.find({ type: TYPE, protocol: 'tcp' });
    browser.on('up', service => {
      const value = serviceEndpoint(service);
      if (value) { services.set(service.fqdn, value); changed(); }
    });
    browser.on('down', service => {
      if (services.delete(service.fqdn)) changed();
    });
  } catch { stop(); }
  return stop;
}

function networkPolicy(cidrs) {
  const ranges = new net.BlockList();
  for (const entry of (cidrs || '').split(',').map(text => text.trim()).filter(Boolean)) {
    const [ip, prefix, ...extra] = entry.split('/');
    if (!net.isIPv4(ip) || !/^([1-9]|[12][0-9]|3[0-2])$/.test(prefix || '') || extra.length) {
      throw new Error('Dashboard network access requires comma-separated IPv4 CIDRs');
    }
    ranges.addSubnet(ip, Number(prefix), 'ipv4');
  }
  return socket => {
    const ip = socket.remoteAddress?.replace(/^::ffff:/, '');
    return !!socket.encrypted && net.isIPv4(ip) && ranges.check(ip, 'ipv4');
  };
}

module.exports = { endpoint, endpointKey, endpointUrl, serviceEndpoint, dashboardConfig, publishServer, browseServers, networkPolicy };
