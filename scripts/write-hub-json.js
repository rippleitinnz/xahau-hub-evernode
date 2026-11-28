#!/usr/bin/env node
// write-hub-json.js: client/hub.json from client/hub.json.example + instance.json.
// Never overwrites an existing hub.json (backs it up and rewrites only `nodes`).
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const inst = JSON.parse(fs.readFileSync(path.join(root, 'instance.json'), 'utf8'));
const target = path.join(root, 'client', 'hub.json');
let hub;
if (fs.existsSync(target)) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
  fs.copyFileSync(target, `${target}.bak.${stamp}`);
  hub = JSON.parse(fs.readFileSync(target, 'utf8'));
} else {
  hub = JSON.parse(fs.readFileSync(path.join(root, 'client', 'hub.json.example'), 'utf8'));
}
hub.nodes = { [inst.pubkey]: { gpTcpPort: Number(inst.gp_tcp_port) } };
hub.comment = `Hub on ${inst.domain} (${inst.host}), instance ${inst.name}.`;
fs.writeFileSync(target, JSON.stringify(hub, null, 2) + '\n');
console.log(`wrote ${target}: nodes = ${inst.pubkey.slice(0, 16)}... gpTcpPort ${inst.gp_tcp_port}`);
