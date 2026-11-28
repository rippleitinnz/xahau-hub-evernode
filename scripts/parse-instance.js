#!/usr/bin/env node
// parse-instance.js <evdevkit-log> <instance.json> <host>
// Pulls the "Instance created! { ... }" block out of evdevkit output (a JS object
// literal, not JSON) and writes instance.json. Never evaluates the text.
const fs = require('fs');
const [logFile, outFile, host] = process.argv.slice(2);
const log = fs.readFileSync(logFile, 'utf8').replace(/\x1b\[[0-9;]*m/g, '');
const at = log.lastIndexOf('Instance created!');
if (at < 0) { console.error('no "Instance created!" block in ' + logFile); process.exit(1); }
const block = log.slice(at, log.indexOf('}', at) + 1);
const inst = { host };
for (const m of block.matchAll(/(\w+):\s*'([^']*)'/g)) inst[m[1]] = m[2];
for (const m of block.matchAll(/(\w+):\s*(\d+)\s*[,\n}]/g)) if (!(m[1] in inst)) inst[m[1]] = Number(m[2]);
for (const k of ['name', 'pubkey', 'domain', 'user_port', 'gp_tcp_port']) {
  if (!inst[k]) { console.error(`instance block missing ${k}`); process.exit(1); }
}
fs.writeFileSync(outFile, JSON.stringify(inst, null, 2) + '\n');
console.log(`wrote ${outFile}: ${inst.domain} pubkey ${inst.pubkey.slice(0, 16)}... user ${inst.user_port} gp_tcp ${inst.gp_tcp_port}`);
