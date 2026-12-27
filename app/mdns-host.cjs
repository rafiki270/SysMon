'use strict';
const os = require('node:os');
const { createHash } = require('node:crypto');

// bonjour-service publishes address records for its SRV target. Claiming the
// OS hostname with a different set of interface addresses can make macOS
// rename itself. Give each independent publisher its own .local name.
function serviceHost(role, hostname = os.hostname()) {
  const machine = hostname.toLowerCase().replace(/\.$/, '').replace(/\.local$/, '');
  const prefix = `sysmon-${role}-`;
  // Keep a single DNS label without truncating distinct long names to the same prefix.
  const suffix = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(machine) && prefix.length + machine.length <= 63
    ? machine : createHash('sha256').update(machine).digest('hex').slice(0, 16);
  return prefix + suffix + '.local';
}

module.exports = { serviceHost };
