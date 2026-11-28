// =============================================================================
// XAHAU HUB on Evernode: app.js (standalone, evdevkit-deployed)
// =============================================================================
// Called as run(ctx) by contract/index.js every HotPocket round. Based on the
// cluster-manager xahau-hub app.js (1.2.8-hub), with no cluster-manager
// dependency:
//   - `update` replaces app.js / xahaud.cfg.template in contract state, so the
//     contract can be upgraded without the cluster manager's upgrade handler.
//   - status reports cgroup CPU (cores) and xahaud CPU seconds.
//
// xahaud runs as a DETACHED child (own session) and survives across rounds.
// Everything heavy lives OUTSIDE the HPFS state dir, in /contract/xahau-hub.
//
// Consensus vs readonly:
//   - Mutating commands reply with a deterministic ack only. Each node writes
//     its own result to last_result.json, read back with the readonly `result`.
//   - Readonly commands (status, dlstatus, log, result, config, version) answer
//     from the node you are connected to.
//
// Per-node config: `configure` takes nodes: { <node_pubkey>: { gpTcpPort } }.
// Nodes not listed are disabled (any running xahaud on them is stopped).
// A single-instance deploy simply lists its one node.
// =============================================================================

const APP_VERSION = '2.0.1';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const STATE = __dirname;
const HUB = process.env.XAHAU_HUB_DIR || '/contract/xahau-hub';
const BIN_DIR = path.join(HUB, 'bin');
const BIN = path.join(BIN_DIR, 'xahaud');
const ETC = path.join(HUB, 'etc');
const CFG = path.join(ETC, 'xahaud.cfg');
const VL_FILE = path.join(ETC, 'validators-xahau.txt');
const DB = path.join(HUB, 'db');
const LOG = path.join(HUB, 'log');
const HUB_JSON = path.join(HUB, 'hub.json');
const PID_FILE = path.join(HUB, 'xahaud.pid');
const LAST_START = path.join(HUB, 'last_start');
const LAST_RESULT = path.join(HUB, 'last_result.json');
const DL_STATUS = path.join(HUB, 'download.json');
const DOWNLOADER = path.join(HUB, 'downloader.js');
const HP_ROUND = path.join(HUB, 'hp-round.json');   // lcl + UNL saved each consensus round
const RPC_PORT = 5009;
// HotPocket's own logs (hp.log, contract stdout/stderr) as seen from inside the instance.
const HP_LOG_DIR = process.env.XAHAU_HP_LOG_DIR || '/contract/log';
const RESTART_BACKOFF_MS = 30000;

// Files `update` may replace in contract state. index.js is deliberately not
// on the list: a broken entry point can't be fixed from inside the contract.
const UPDATABLE = new Set(['app.js', 'xahaud.cfg.template']);

const READ_CMDS = new Set(['status', 'dlstatus', 'log', 'result', 'config', 'version', 'hplog']);
const MUTATE_CMDS = new Set(['configure', 'install', 'start', 'stop', 'restart', 'autostart', 'reserve', 'rpc', 'update']);

const DEFAULTS = {
  enabled: false,
  gpTcpPort: null,
  nodeSize: 'tiny',
  onlineDelete: 512,
  ledgerHistory: 256,
  peersMax: 40,
  binUrl: null,
  binSha256: null,
  autostart: false,
};

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function ensureDirs() {
  for (const d of [HUB, BIN_DIR, ETC, DB, LOG]) fs.mkdirSync(d, { recursive: true });
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJson(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

function hubConfig() {
  return { ...DEFAULTS, ...readJson(HUB_JSON, {}) };
}

// The management key, written into the bundle by scripts/deploy.sh.
function authorizedKey() {
  try { return fs.readFileSync(path.join(STATE, 'authorized_pubkey.txt'), 'utf8').trim().toLowerCase(); }
  catch { return null; }
}

function readPid() {
  try { return parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10) || null; } catch { return null; }
}

function isXahaudPid(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') return false; }
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('xahaud'); } // guard PID reuse
  catch { return false; }
}

function running() {
  const pid = readPid();
  return isXahaudPid(pid) ? pid : null;
}

function fileSize(f) {
  try { return fs.statSync(f).size; } catch { return null; }
}

function dirSizeBytes(dir) {
  let total = 0;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    try {
      if (e.isDirectory()) total += dirSizeBytes(p);
      else if (e.isFile()) total += fs.statSync(p).size;
    } catch { /* ignore */ }
  }
  return total;
}

const mb = (b) => (b == null ? null : Math.round(b / 1048576));

function readFirst(files) {
  for (const f of files) {
    try { return fs.readFileSync(f, 'utf8').trim(); } catch { /* next */ }
  }
  return null;
}

function cgroupMemory() {
  const max = readFirst(['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']);
  const cur = readFirst(['/sys/fs/cgroup/memory.current', '/sys/fs/cgroup/memory/memory.usage_in_bytes']);
  // cgroup v2 says 'max'; v1 uses a huge sentinel (~2^63) for "no limit"
  const toMb = (v) => {
    if (v == null) return null;
    if (v === 'max') return 'unlimited';
    const n = Number(v);
    return n > 2 ** 50 ? 'unlimited' : mb(n);
  };
  return { maxMb: toMb(max), currentMb: toMb(cur) };
}

// CPU quota as cores. v2: cpu.max = "<quota|max> <period>"; v1: cfs_quota_us / cfs_period_us.
// 'unlimited' can also mean the host enforces it on the sashi user slice, outside the container's view.
function cgroupCpu() {
  const v2 = readFirst(['/sys/fs/cgroup/cpu.max']);
  if (v2) {
    const [q, p] = v2.split(/\s+/);
    if (q === 'max') return { raw: v2, cores: 'unlimited' };
    return { raw: v2, cores: Math.round((Number(q) / Number(p)) * 100) / 100 };
  }
  const q = readFirst(['/sys/fs/cgroup/cpu/cpu.cfs_quota_us', '/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_quota_us']);
  const p = readFirst(['/sys/fs/cgroup/cpu/cpu.cfs_period_us', '/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_period_us']);
  if (q == null || p == null) return { raw: null, cores: null };
  if (Number(q) < 0) return { raw: `${q} ${p}`, cores: 'unlimited' };
  return { raw: `${q} ${p}`, cores: Math.round((Number(q) / Number(p)) * 100) / 100 };
}

function procRssMb(pid) {
  try {
    const m = fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)\s+kB/);
    return m ? Math.round(parseInt(m[1], 10) / 1024) : null;
  } catch { return null; }
}

// utime + stime in seconds, so two status calls give a CPU rate.
function procCpuSeconds(pid) {
  try {
    const f = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const parts = f.slice(f.lastIndexOf(')') + 2).split(' ');
    const ticks = parseInt(parts[11], 10) + parseInt(parts[12], 10);
    return Math.round((ticks / 100) * 10) / 10;
  } catch { return null; }
}

function diskFreeMb() {
  try { const s = fs.statfsSync(HUB); return mb(s.bavail * s.bsize); } catch { return null; }
}

function rpc(method, params = {}, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ method, params: [params] });
    const req = http.request({
      host: '127.0.0.1', port: RPC_PORT, method: 'POST', path: '/',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: timeoutMs,
    }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try { resolve(JSON.parse(data).result); } catch { resolve({ error: 'bad_json', raw: data.slice(0, 500) }); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ error: 'rpc_timeout' }); });
    req.on('error', (e) => resolve({ error: 'rpc_unreachable', message: e.message }));
    req.write(body);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// configure
// ---------------------------------------------------------------------------
function renderCfg(c) {
  const tpl = fs.readFileSync(path.join(STATE, 'xahaud.cfg.template'), 'utf8');
  return tpl
    .replace(/{{GP_TCP_PORT}}/g, String(c.gpTcpPort))
    .replace(/{{RPC_PORT}}/g, String(RPC_PORT))
    .replace(/{{NODE_SIZE}}/g, c.nodeSize)
    .replace(/{{ONLINE_DELETE}}/g, String(c.onlineDelete))
    .replace(/{{LEDGER_HISTORY}}/g, String(c.ledgerHistory))
    .replace(/{{PEERS_MAX}}/g, String(c.peersMax))
    .replace(/{{DB}}/g, DB)
    .replace(/{{LOG}}/g, LOG);
}

function configure(p, myKey) {
  const c = hubConfig();
  for (const k of ['nodeSize', 'onlineDelete', 'ledgerHistory', 'peersMax', 'binUrl', 'binSha256', 'autostart']) {
    if (p[k] !== undefined) c[k] = p[k];
  }
  if (!['tiny', 'small', 'medium', 'large', 'huge'].includes(c.nodeSize)) return { error: 'invalid nodeSize' };

  const nodes = p.nodes || {};
  const mine = Object.entries(nodes).find(([k]) => k.toLowerCase() === myKey);

  if (!mine) {
    c.enabled = false;
    writeJson(HUB_JSON, c);
    const s = running() ? stop() : null;
    return { ok: true, enabled: false, message: 'this node is not in the nodes map: hub disabled', stopped: s };
  }

  const port = parseInt(mine[1].gpTcpPort, 10);
  if (!port || port < 1024 || port > 65535) return { error: `invalid gpTcpPort for ${myKey}` };
  c.enabled = true;
  c.gpTcpPort = port;

  writeJson(HUB_JSON, c);
  fs.writeFileSync(CFG, renderCfg(c));
  if (typeof p.validatorsTxt === 'string' && p.validatorsTxt.length > 0) fs.writeFileSync(VL_FILE, p.validatorsTxt);

  return {
    ok: true,
    enabled: true,
    gpTcpPort: port,
    validatorsFile: fs.existsSync(VL_FILE) ? 'present' : 'MISSING: send validatorsTxt',
    note: running() ? 'xahaud is running: restart to apply' : undefined,
  };
}

// ---------------------------------------------------------------------------
// update (self-upgrade of app.js / template, no cluster manager needed)
// ---------------------------------------------------------------------------
// files: { "app.js": "<base64>", "xahaud.cfg.template": "<base64>" }
// Each file is written to a temp name, app.js is syntax-checked with node --check,
// then all are renamed into place together. HotPocket starts a fresh contract
// process every round, so new code runs from the next round.
function update(p) {
  const files = p.files;
  if (!files || typeof files !== 'object' || !Object.keys(files).length) return { error: 'files: { name: base64 } required' };
  const bad = Object.keys(files).filter((f) => !UPDATABLE.has(f));
  if (bad.length) return { error: `not updatable: ${bad.join(', ')}`, allowed: [...UPDATABLE] };

  const staged = [];
  try {
    for (const [name, b64] of Object.entries(files)) {
      const buf = Buffer.from(String(b64), 'base64');
      if (!buf.length) throw new Error(`${name}: empty`);
      const tmp = path.join(STATE, `.new.${name}`);   // keep the real extension: node --check needs .js
      fs.writeFileSync(tmp, buf);
      if (name.endsWith('.js')) {
        const r = spawnSync(process.execPath, ['--check', tmp], { encoding: 'utf8' });
        if (r.status !== 0) throw new Error(`${name}: syntax check failed: ${(r.stderr || '').split('\n').slice(0, 3).join(' ')}`);
      }
      staged.push({ name, tmp, bytes: buf.length });
    }
  } catch (e) {
    for (const s of staged) fs.rmSync(s.tmp, { force: true });
    return { error: e.message };
  }
  for (const s of staged) fs.renameSync(s.tmp, path.join(STATE, s.name));
  return {
    ok: true,
    updated: staged.map((s) => ({ file: s.name, bytes: s.bytes })),
    note: 'new app.js runs from the next round; template changes apply at the next configure',
  };
}

// ---------------------------------------------------------------------------
// download (detached; survives the round)
// ---------------------------------------------------------------------------
const DOWNLOADER_SRC = `
const https = require('https'), http = require('http'), fs = require('fs'), crypto = require('crypto');
const [url, sha, dest, statusFile] = process.argv.slice(2);
const st = (o) => fs.writeFileSync(statusFile, JSON.stringify({ ...o, url }, null, 2));
function get(u, hops) {
  if (hops > 8) return st({ state: 'error', error: 'too many redirects' });
  const mod = u.startsWith('https') ? https : http;
  mod.get(u, (res) => {
    if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
      res.resume();
      return get(new URL(res.headers.location, u).toString(), hops + 1);
    }
    if (res.statusCode !== 200) { res.resume(); return st({ state: 'error', error: 'HTTP ' + res.statusCode }); }
    const total = parseInt(res.headers['content-length'] || '0', 10);
    const hash = crypto.createHash('sha256');
    const tmp = dest + '.part';
    const out = fs.createWriteStream(tmp);
    let got = 0, last = 0;
    res.on('data', (c) => {
      hash.update(c); got += c.length;
      if (Date.now() - last > 2000) { last = Date.now(); st({ state: 'downloading', bytes: got, total }); }
    });
    res.pipe(out);
    out.on('finish', () => {
      const digest = hash.digest('hex');
      if (sha && digest.toLowerCase() !== sha.toLowerCase()) {
        fs.rmSync(tmp, { force: true });
        return st({ state: 'error', error: 'sha256 mismatch', expected: sha, got: digest });
      }
      fs.chmodSync(tmp, 0o755);
      fs.renameSync(tmp, dest);
      st({ state: 'done', bytes: got, sha256: digest, verified: !!sha });
    });
    out.on('error', (e) => st({ state: 'error', error: e.message }));
  }).on('error', (e) => st({ state: 'error', error: e.message }));
}
st({ state: 'starting' });
get(url, 0);
`;

function install() {
  const c = hubConfig();
  if (!c.enabled) return { ok: true, skipped: 'hub disabled on this node' };
  if (!c.binUrl) return { error: 'binUrl not configured' };
  if (!c.binSha256) return { error: 'binSha256 not configured (refusing unverified binary)' };
  if (running()) return { error: 'stop xahaud before reinstalling' };
  const dl = readJson(DL_STATUS, {});
  if (dl.state === 'downloading' || dl.state === 'starting') return { error: 'download already in progress', dl };

  fs.writeFileSync(DOWNLOADER, DOWNLOADER_SRC);
  const child = spawn(process.execPath, [DOWNLOADER, c.binUrl, c.binSha256, BIN, DL_STATUS], {
    detached: true, stdio: 'ignore', cwd: HUB,
  });
  child.unref();
  return { ok: true, message: 'download started; poll with dlstatus', pid: child.pid };
}

// ---------------------------------------------------------------------------
// process control
// ---------------------------------------------------------------------------
function start() {
  const c = hubConfig();
  if (!c.enabled) return { ok: true, skipped: 'hub disabled on this node' };
  const pid = running();
  if (pid) return { ok: true, message: 'already running', pid };
  if (!fs.existsSync(BIN)) return { error: 'xahaud binary missing: run install' };
  if (!fs.existsSync(CFG)) return { error: 'config missing: run configure' };
  if (!fs.existsSync(VL_FILE)) return { error: 'validators-xahau.txt missing: configure with validatorsTxt' };

  const out = fs.openSync(path.join(LOG, 'xahaud.stdout.log'), 'a');
  const child = spawn(BIN, ['--conf', CFG], { detached: true, stdio: ['ignore', out, out], cwd: HUB });
  child.unref();
  fs.closeSync(out);
  fs.writeFileSync(PID_FILE, String(child.pid));
  fs.writeFileSync(LAST_START, String(Date.now()));
  return { ok: true, message: 'started', pid: child.pid };
}

function stop() {
  const pid = running();
  if (!pid) return { ok: true, message: 'not running' };
  try { process.kill(pid, 'SIGTERM'); } catch (e) { return { error: e.message }; }
  return { ok: true, message: 'SIGTERM sent', pid };
}

async function restart() {
  const s = stop();
  for (let i = 0; i < 60 && running(); i++) await new Promise((r) => setTimeout(r, 500));
  if (running()) return { error: 'xahaud did not stop within 30s', stop: s };
  return start();
}

function watchdog() {
  const c = hubConfig();
  if (!c.enabled || !c.autostart || running()) return;
  let last = 0;
  try { last = parseInt(fs.readFileSync(LAST_START, 'utf8'), 10) || 0; } catch { /* none */ }
  if (Date.now() - last < RESTART_BACKOFF_MS) return;
  console.log('[hub watchdog]', JSON.stringify(start()));
}

// ---------------------------------------------------------------------------
// readonly views
// ---------------------------------------------------------------------------
function evernodeInfo(ctx) {
  let hp = null;
  try { hp = JSON.parse(fs.readFileSync('/contract/cfg/hp.cfg', 'utf8')); } catch { /* not readable */ }
  const round = readJson(HP_ROUND, null);
  const pick = (o, ...p) => p.reduce((v, k) => (v && v[k] !== undefined ? v[k] : undefined), o);
  return {
    hpVersion: pick(hp, 'hp_version') ?? pick(hp, 'version') ?? null,
    contractId: ctx.contractId ?? pick(hp, 'contract', 'id') ?? null,
    appVersion: APP_VERSION,
    instancePubkey: ctx.publicKey ?? pick(hp, 'node', 'public_key') ?? null,
    unlSize: round ? round.unl : null,
    roundtimeMs: pick(hp, 'contract', 'consensus', 'roundtime') ?? null,
    userPort: pick(hp, 'user', 'port') ?? null,
    peerPort: pick(hp, 'mesh', 'port') ?? null,
    lcl: round ? round.lcl : null,
    lclAgeS: round ? Math.round((Date.now() - round.at) / 1000) : null,
    container: { hostname: os.hostname(), kernel: os.release(), node: process.version, cpus: os.cpus().length, hostMemMb: mb(os.totalmem()) },
  };
}

async function status(myKey, ctx) {
  const pid = running();
  const c = hubConfig();
  let server = null;
  if (pid) {
    const si = await rpc('server_info');
    const i = si && si.info;
    server = i ? {
      build_version: i.build_version,
      server_state: i.server_state,
      peers: i.peers,
      complete_ledgers: i.complete_ledgers,
      validated_seq: i.validated_ledger && i.validated_ledger.seq,
      validated_age: i.validated_ledger && i.validated_ledger.age,
      load_factor: i.load_factor,
      io_latency_ms: i.io_latency_ms,
      uptime: i.uptime,
      pubkey_node: i.pubkey_node,
      network_id: i.network_id,
    } : si;
  }
  return {
    ok: true,
    node: myKey,
    evernode: ctx ? evernodeInfo(ctx) : null,
    enabled: c.enabled,
    running: !!pid,
    pid,
    autostart: c.autostart,
    gpTcpPort: c.gpTcpPort,
    binary: { present: fs.existsSync(BIN), sizeMb: mb(fileSize(BIN)) },
    download: readJson(DL_STATUS, null),
    server,
    resources: {
      rssMb: pid ? procRssMb(pid) : null,
      cpuSeconds: pid ? procCpuSeconds(pid) : null,
      cgroupMem: cgroupMemory(),
      cgroupCpu: cgroupCpu(),
      dbMb: mb(dirSizeBytes(DB)),
      diskFreeMb: diskFreeMb(),
    },
  };
}

// List files under HP_LOG_DIR (3 levels) so you can see what HotPocket writes without guessing names.
function listLogs(dir, base = dir, depth = 0, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && depth < 3) listLogs(p, base, depth + 1, out);
    else if (e.isFile()) { try { const st = fs.statSync(p); out.push({ file: path.relative(base, p), kb: Math.round(st.size / 1024), modified: st.mtime.toISOString() }); } catch { /* ignore */ } }
  }
  return out;
}

function hplog(msg) {
  if (!msg.file) return { ok: true, dir: HP_LOG_DIR, files: listLogs(HP_LOG_DIR).sort((a, b) => b.modified.localeCompare(a.modified)) };
  const target = path.resolve(HP_LOG_DIR, String(msg.file));
  if (!target.startsWith(path.resolve(HP_LOG_DIR) + path.sep)) return { error: 'file must be inside ' + HP_LOG_DIR };
  const n = Math.min(parseInt(msg.lines, 10) || 50, 500);
  return { ok: true, file: path.relative(HP_LOG_DIR, target), log: tail(target, n) };
}

function tail(file, lines) {
  try {
    const fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 65536);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    return buf.toString('utf8').split('\n').slice(-lines).join('\n');
  } catch (e) { return `(no log: ${e.message})`; }
}

async function reserve(peers) {
  if (!hubConfig().enabled) return { ok: true, skipped: 'hub disabled on this node' };
  if (!Array.isArray(peers) || !peers.length) return { error: 'peers: [{key, desc}] required' };
  if (!running()) return { error: 'xahaud not running' };
  const results = [];
  for (const p of peers) {
    results.push({ key: p.key, result: await rpc('peer_reservations_add', { public_key: p.key, description: p.desc || 'unl' }) });
  }
  return { ok: true, results, list: await rpc('peer_reservations_list') };
}

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------
async function mutate(msg, myKey) {
  switch (msg.cmd) {
    case 'configure': return configure(msg, myKey);
    case 'install': return install();
    case 'start': return start();
    case 'stop': return stop();
    case 'restart': return restart();
    case 'autostart': {
      const c = hubConfig(); c.autostart = !!msg.enabled; writeJson(HUB_JSON, c);
      return { ok: true, autostart: c.autostart };
    }
    case 'reserve': return reserve(msg.peers);
    case 'update': return update(msg);
    case 'rpc':
      if (!running()) return { error: 'xahaud not running' };
      if (!msg.method) return { error: 'method required' };
      return { ok: true, result: await rpc(msg.method, msg.params || {}, 10000) };
  }
}

async function read(msg, myKey, ctx) {
  switch (msg.cmd) {
    case 'status': return status(myKey, ctx);
    case 'version': return { ok: true, node: myKey, appVersion: APP_VERSION };
    case 'hplog': return { node: myKey, ...hplog(msg) };
    case 'dlstatus': return { ok: true, node: myKey, download: readJson(DL_STATUS, null), binaryPresent: fs.existsSync(BIN) };
    case 'log': {
      const n = Math.min(parseInt(msg.lines, 10) || 50, 500);
      const which = msg.file === 'stdout' ? 'xahaud.stdout.log' : 'debug.log';
      return { ok: true, node: myKey, file: which, log: tail(path.join(LOG, which), n) };
    }
    case 'result': return { ok: true, node: myKey, last: readJson(LAST_RESULT, null) };
    case 'config': {
      let cfg = null;
      try { cfg = fs.readFileSync(CFG, 'utf8'); } catch { /* not rendered yet */ }
      return { ok: true, node: myKey, hub: readJson(HUB_JSON, null), xahaudCfg: cfg };
    }
  }
}

async function run(ctx) {
  ensureDirs();
  const myKey = String(ctx.publicKey || '').toLowerCase();

  if (!ctx.readonly) {
    try { writeJson(HP_ROUND, { lcl: ctx.lclSeqNo, unl: ctx.unl.count(), at: Date.now() }); } catch { /* ignore */ }
    try { watchdog(); } catch (e) { console.error('[hub watchdog]', e.message); }
  }

  const auth = authorizedKey();
  for (const user of ctx.users.list()) {
    for (const input of user.inputs) {
      let msg;
      try { msg = JSON.parse((await ctx.users.read(input)).toString()); } catch { continue; }
      if (!msg || typeof msg.cmd !== 'string') continue;

      if (!auth || user.publicKey.toLowerCase() !== auth) {
        await user.send(JSON.stringify({ cmd: msg.cmd, error: 'unauthorized' }));
        continue;
      }

      if (ctx.readonly) {
        if (READ_CMDS.has(msg.cmd)) {
          let res;
          try { res = await read(msg, myKey, ctx); } catch (e) { res = { error: 'exception', message: e.message }; }
          await user.send(JSON.stringify({ cmd: msg.cmd, ...res }));
        } else {
          await user.send(JSON.stringify({ cmd: msg.cmd, error: 'mutating command: submit as consensus input' }));
        }
        continue;
      }

      // consensus path: deterministic ack only; node-specific result goes to last_result.json
      if (!MUTATE_CMDS.has(msg.cmd)) {
        await user.send(JSON.stringify({ cmd: msg.cmd, error: 'readonly command: use a read request' }));
        continue;
      }
      let res;
      try { res = await mutate(msg, myKey); } catch (e) { res = { error: 'exception', message: e.message }; }
      try { writeJson(LAST_RESULT, { lcl: ctx.lclSeqNo, cmd: msg.cmd, result: res }); } catch { /* ignore */ }
      await user.send(JSON.stringify({ cmd: msg.cmd, accepted: true, lcl: ctx.lclSeqNo }));
    }
  }
}

module.exports = { run, APP_VERSION };
