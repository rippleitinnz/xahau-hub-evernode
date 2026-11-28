#!/usr/bin/env node
// hub-client.js: drive the standalone xahau-hub contract on an Evernode instance.
//
// env (or ../.env):
//   EV_USER_PRIVATE_KEY      your HotPocket management key (evdevkit keygen)
//   HUB_URLS                 optional: "wss://host:user_port,..." (default: from ../instance.json)
//
// Read commands run against EVERY node (each answers for itself).
// Mutating commands are submitted once (consensus applies them on all nodes),
// then each node's own result is read back with `result`.
//
// usage:
//   node hub-client.js configure hub.json
//   node hub-client.js install
//   node hub-client.js dlstatus
//   node hub-client.js start | stop | restart
//   node hub-client.js autostart on|off
//   node hub-client.js status | config | version | result
//   node hub-client.js log [lines] [stdout]                  xahaud debug.log / stdout
//   node hub-client.js hplog                                 list HotPocket / contract log files
//   node hub-client.js hplog <file> [lines]                  tail one of them
//   node hub-client.js reserve reservations.txt     (lines: <node_pubkey> <description>)
//   node hub-client.js rpc <method> ['{"json":"params"}']
//   node hub-client.js update [app.js] [xahaud.cfg.template]   (default: both, from ../contract)

const HotPocket = require('hotpocket-js-client');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const READ_CMDS = new Set(['status', 'dlstatus', 'log', 'result', 'config', 'version', 'hplog']);
const UPDATABLE = ['app.js', 'xahaud.cfg.template'];

function die(m) { console.error(m); process.exit(1); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadEnv(file) {
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch { /* optional */ }
}

function nodeUrls() {
  const fromEnv = (process.env.HUB_URLS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (fromEnv.length) return fromEnv;
  try {
    const inst = JSON.parse(fs.readFileSync(path.join(ROOT, 'instance.json'), 'utf8'));
    const list = Array.isArray(inst) ? inst : [inst];
    return list.map((i) => `wss://${i.domain}:${i.user_port}`);
  } catch { return []; }
}

function buildPayload(cmd, args) {
  switch (cmd) {
    case 'configure': {
      if (!args[0]) die('configure <hub.json>');
      const file = path.resolve(args[0]);
      const p = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (p.validatorsFile) {
        p.validatorsTxt = fs.readFileSync(path.resolve(path.dirname(file), p.validatorsFile), 'utf8');
        delete p.validatorsFile;
      }
      delete p.comment;
      return { cmd, ...p };
    }
    case 'update': {
      const names = args.length ? args : UPDATABLE;
      const files = {};
      for (const n of names) {
        if (!UPDATABLE.includes(n)) die(`not updatable: ${n} (allowed: ${UPDATABLE.join(', ')})`);
        const f = path.join(ROOT, 'contract', n);
        files[n] = fs.readFileSync(f).toString('base64');
        console.log(`  sending ${n} (${fs.statSync(f).size} bytes)`);
      }
      return { cmd, files };
    }
    case 'autostart': return { cmd, enabled: args[0] === 'on' };
    case 'hplog': return args[0] ? { cmd, file: args[0], lines: parseInt(args[1], 10) || 50 } : { cmd };
    case 'log': return { cmd, lines: parseInt(args[0], 10) || 50, file: args[1] === 'stdout' ? 'stdout' : 'debug' };
    case 'reserve': {
      if (!args[0]) die('reserve <reservations.txt>');
      const peers = fs.readFileSync(args[0], 'utf8').split('\n')
        .map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
        .map((l) => { const [key, ...d] = l.split(/\s+/); return { key, desc: d.join(' ') || 'unl' }; });
      return { cmd, peers };
    }
    case 'rpc':
      if (!args[0]) die('rpc <method> [params-json]');
      return { cmd, method: args[0], params: args[1] ? JSON.parse(args[1]) : {} };
    case 'install': case 'dlstatus': case 'start': case 'stop': case 'restart':
    case 'status': case 'result': case 'config': case 'version':
      return { cmd };
    default: die(`unknown command: ${cmd}`);
  }
}

function show(url, out) {
  console.log(`\n=== ${url} ===`);
  try {
    const o = typeof out === 'string' ? JSON.parse(out) : out;
    if (o && (o.cmd === 'log' || o.cmd === 'hplog') && typeof o.log === 'string') { console.log(`node ${o.node}  ${o.file || ''}\n${o.log}`); return; }
    if (o && o.cmd === 'hplog' && Array.isArray(o.files)) { console.log(`node ${o.node}  ${o.dir}`); for (const f of o.files) console.log(`  ${String(f.kb).padStart(8)} KB  ${f.modified}  ${f.file}`); return; }
    if (o && o.cmd === 'config') { console.log(`node ${o.node}\n--- hub.json ---\n${JSON.stringify(o.hub, null, 2)}\n--- xahaud.cfg ---\n${o.xahaudCfg || '(not rendered yet)'}`); return; }
    console.log(JSON.stringify(o, null, 2));
  } catch { console.log(out); }
}

async function connect(url, keys) {
  return HotPocket.createClient([url], keys, { protocol: HotPocket.protocols.json });
}

async function readFrom(url, keys, payload) {
  const client = await connect(url, keys);
  try {
    if (!(await client.connect())) { show(url, { error: 'could not connect' }); return; }
    const out = await client.submitContractReadRequest(payload);
    show(url, out);
  } catch (e) {
    show(url, { error: e.message });
  } finally {
    await client.close().catch(() => {});
  }
}

async function submitTo(url, keys, payload) {
  const client = await connect(url, keys);
  // Listener MUST be registered before connect(); never close inside it.
  let done;
  const got = new Promise((r) => (done = r));
  client.on(HotPocket.events.contractOutput, (result) => {
    for (const o of result.outputs) show(`${url} (consensus ack)`, o);
    done(true);
  });
  if (!(await client.connect())) die(`could not connect to ${url}`);
  const sub = await client.submitContractInput(payload);
  const st = await sub.submissionStatus;
  if (st.status !== 'accepted') { console.error('submission:', st); await client.close().catch(() => {}); return false; }
  const ok = await Promise.race([got, sleep(60000).then(() => false)]);
  if (!ok) console.error('no ack within 60s');
  await client.close().catch(() => {});
  return ok;
}

async function main() {
  loadEnv(path.join(ROOT, '.env'));
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd) die('usage: node hub-client.js <command> [...]  (see header)');

  const urls = nodeUrls();
  const privateKey = process.env.EV_USER_PRIVATE_KEY;
  if (!urls.length) die('no nodes: set HUB_URLS or run scripts/deploy.sh to write instance.json');
  if (!privateKey) die('set EV_USER_PRIVATE_KEY (in .env)');
  // hotpocket-js-client wants binary keys; derive them from the hex private key.
  const keys = await HotPocket.generateKeys(privateKey);
  if (process.env.EV_USER_PUBLIC_KEY) {
    const derived = Buffer.from(keys.publicKey).toString('hex');
    if (derived.toLowerCase() !== process.env.EV_USER_PUBLIC_KEY.toLowerCase()) die(`EV_USER_PUBLIC_KEY does not match the private key (derived ${derived})`);
  }

  const payload = JSON.stringify(buildPayload(cmd, args));

  if (READ_CMDS.has(cmd)) {
    for (const url of urls) await readFrom(url, keys, payload);
  } else {
    const ok = await submitTo(urls[0], keys, payload);
    if (ok) {
      await sleep(cmd === 'restart' ? 12000 : (cmd === 'update' ? 8000 : 2000));
      const rp = JSON.stringify({ cmd: 'result' });
      for (const url of urls) await readFrom(url, keys, rp);
      if (cmd === 'update') {
        await sleep(6000);
        const vp = JSON.stringify({ cmd: 'version' });
        for (const url of urls) await readFrom(url, keys, vp);
      }
    }
  }
  process.exit(0);
}

main().catch((e) => die(`fatal: ${e.stack || e}`));
