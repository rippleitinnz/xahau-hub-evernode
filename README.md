# xahau-hub-evernode

Run a small **xahaud** node (hub) on a single Evernode instance, deployed with
**evdevkit only**: no cluster manager. You choose the host and the tenant
account that pays for the lease.

The contract downloads a pinned, sha256-verified xahaud release into the
instance, renders its config, and runs it as a detached process that survives
HotPocket rounds. `client/hub-client.js` drives it.

## Layout

```
contract/
  index.js                minimal HotPocket entry point (never self-updated)
  app.js                  hub logic: configure, install, start/stop, status, update ...
  xahaud.cfg.template     NuDB on disk, no tx tables, no pathfinding
  hp.cfg.override.json    read_request_exec on, roundtime 5000 (applied at bundle time)
  hp.init.cfg.json        initial HotPocket config (log level, consensus, no peer discovery)
  package.json            hotpocket-nodejs-contract 0.7.4
client/
  hub-client.js           commands (talks HotPocket to the instance)
  hub.json.example        settings template; deploy.sh writes hub.json from it
  validators-xahau.txt    Xahau validator list publishers
  hub-check-external.sh   run from outside your network: is the peer port reachable?
scripts/
  deploy.sh               acquire + deploy one instance, write instance.json and hub.json
  extend.sh               extend the lease
  parse-instance.js       evdevkit output -> instance.json
  write-hub-json.js       instance.json -> client/hub.json (nodes map)
.env.example              EV_TENANT_SECRET, EV_USER_PRIVATE_KEY
```

Git-ignored, never committed: `.env`, `instance.json`, `client/hub.json`,
`contract/authorized_pubkey.txt`, deploy logs, `node_modules`.

## Requirements

- Node.js 20+ and `npm i -g evdevkit`
- A Xahau account with EVR for the lease (your tenant account)
- A HotPocket management key: `evdevkit keygen`
- A host with enough per-instance resources for xahaud (see *Choosing a host*)

## Deploy

```bash
git clone <this repo> && cd xahau-hub-evernode
cp .env.example .env && chmod 600 .env     # fill in EV_TENANT_SECRET, EV_USER_PRIVATE_KEY
./scripts/deploy.sh <host_r_address> 24    # 24 = lease in moments (hours)
```

`deploy.sh`:
1. installs contract and client dependencies
2. writes `contract/authorized_pubkey.txt` from your management key. Only that
   key can send hub commands.
3. runs `evdevkit acquire-and-deploy`, which acquires and deploys in one step,
   so there is no bootstrap-window race
4. saves `instance.json` (instance name, pubkey, domain, ports) and
   `client/hub.json` with this instance in the `nodes` map

## Bring the hub up

```bash
cd client
node hub-client.js status                 # app answers? appVersion, cgroupMem, cgroupCpu
node hub-client.js configure hub.json     # render xahaud.cfg, write validator list
node hub-client.js install                # download + verify the pinned binary
node hub-client.js dlstatus               # until state: done, verified: true
node hub-client.js start
node hub-client.js status                 # server_state -> full; peers, rssMb, cpuSeconds
node hub-client.js autostart on           # optional per-round watchdog
```

The client reads `.env` and `instance.json` itself. Set `HUB_URLS` only to
target other or several nodes.

From outside your network: `client/hub-check-external.sh <instance_ip> <gp_tcp_port>`.

## Keep it running

```bash
./scripts/extend.sh 24        # add 24 moments to the lease
```

xahaud's database is on the instance's disk, so `stop`/`start` and contract
updates don't resync. Losing the lease loses the instance.

## Updating

| What | How |
|---|---|
| xahaud version | set `binUrl` + `binSha256` in `hub.json` → `configure` → `stop` → `install` → `dlstatus` → `start` |
| config values (`nodeSize`, peers, history) | edit `hub.json` → `configure` → `restart` |
| `app.js` or `xahaud.cfg.template` | edit in `contract/` → `node hub-client.js update` (→ `configure` + `restart` if the template changed) |

`update` sends `app.js` and the template to the contract. Each file is
syntax-checked inside the instance (`node --check`) before it replaces the old
one, and anything else, including `index.js`, is refused. A failed check leaves
the running code untouched. New code takes effect from the next round, and
`version` confirms it.

## Commands

| Command | Path | What it does |
|---|---|---|
| `configure hub.json` | consensus | enable this node + port, render xahaud.cfg, write validator list |
| `install` | consensus | detached download of the pinned binary, sha256-verified |
| `start` / `stop` / `restart` | consensus | process control |
| `autostart on\|off` | consensus | per-round watchdog (30s backoff) |
| `reserve file` | consensus | `peer_reservations_add` per line (`<node_pubkey> <description>`) |
| `rpc <method> [json]` | consensus | admin RPC passthrough |
| `update [files]` | consensus | replace `app.js` / template in contract state |
| `status` | read | process, server_info summary, RSS, CPU, cgroup limits, db size, disk |
| `config` | read | stored hub.json + rendered xahaud.cfg |
| `version` | read | running app.js version |
| `dlstatus` / `log [n] [stdout]` / `result` | read | download / log tail / last mutating result |

## Choosing a host

Evernode splits a host evenly across its `max_instance_count`. Per instance:

```
RAM   = ramMb / maxInstances
disk  = diskMb / maxInstances
cores = cpuCount × (cpuMicrosec / 1,000,000) / maxInstances
```

`cpuMicrosec` is the share of the whole machine given to all instances (out of
1,000,000), taken from Sashimono's `user-cgcreate.sh`. A small xahaud hub ran at
about 1.4 GB RSS on `tiny`, so a few GB of RAM per instance and at least 1 core
are comfortable.

## Notes

- The hub's peer port is the instance's `gp_tcp_port`. Admin RPC is
  `127.0.0.1:5009` inside the container only.
- `cgroupCpu: unlimited` can also mean the host enforces CPU on the sashi user
  slice, outside the container's view. Compare `cpuSeconds` against `uptime`
  across two `status` calls to see what you really get.
- Hub inputs use a `cmd` field. Anything else sent to the contract is ignored.
