# xahau-hub-evernode

Run a **xahaud** node on a single [Evernode](https://evernode.org) instance,
deployed with `evdevkit` alone. You choose the host and the Xahau account that
pays for the lease. No cluster manager, no servers of your own.

Inside the instance the contract:
- downloads a pinned xahaud release and checks its sha256 before using it
- renders `xahaud.cfg` from a template and your settings
- runs xahaud as a detached process that survives HotPocket rounds, with an
  optional watchdog to restart it
- answers `status`, log and config requests, and can update its own code

Everything is driven from your machine with `client/hub-client.js`.

---

## Contents

- [How it works](#how-it-works)
- [Repository layout](#repository-layout)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Choosing a host](#choosing-a-host)
- [Configuration](#configuration)
- [Logs](#logs)
- [Extending the lease](#extending-the-lease)
- [Updating](#updating)
- [Command reference](#command-reference)
- [Troubleshooting](#troubleshooting)
- [Security notes](#security-notes)

---

## How it works

```
your machine                              Evernode instance (on the host you chose)
------------                              -----------------------------------------
.env  (tenant secret, management key)
scripts/deploy.sh ── evdevkit ──────────► HotPocket runs contract/index.js every round
                                              └─ app.js
client/hub-client.js ── HotPocket ws ───►        ├─ configure / install / start ...
   (signed with your management key)             └─ xahaud  (detached, peer port = gp_tcp_port)
                                                       /contract/xahau-hub/{bin,etc,db,log}
```

- **Mutating commands** (`configure`, `install`, `start` ...) go in as
  HotPocket consensus inputs. The contract replies with an ack, and the client
  then reads back the node's actual result with `result`.
- **Read commands** (`status`, `log`, `config` ...) are HotPocket read requests
  and answer straight away.
- Only the management key baked in at deploy time (`authorized_pubkey.txt`)
  can send commands. Anyone else gets `unauthorized`.
- xahaud's binary, config, database and logs live in `/contract/xahau-hub`,
  outside HotPocket's replicated state, so they stay put across rounds,
  restarts and contract updates.

## Repository layout

```
contract/
  index.js                minimal HotPocket entry point (never self-updated)
  app.js                  hub logic: configure, install, start/stop, status, logs, update
  xahaud.cfg.template     xahaud config with {{PLACEHOLDERS}}
  hp.cfg.override.json    HotPocket settings applied at bundle time (read requests on, roundtime)
  hp.init.cfg.json        initial HotPocket config (log level, consensus, no peer discovery)
  package.json            hotpocket-nodejs-contract 0.7.4
client/
  hub-client.js           all commands
  hub.json.example        settings template
  validators-xahau.txt    Xahau validator list publishers
  hub-check-external.sh   checks the peer port from outside (needs curl + jq)
scripts/
  deploy.sh               acquire + deploy one instance; writes instance.json, client/hub.json
  extend.sh               extend the lease
  parse-instance.js       evdevkit output -> instance.json
  write-hub-json.js       instance.json -> client/hub.json
.env.example              template for your secrets
```

Created at deploy time and git-ignored: `.env`, `instance.json`,
`client/hub.json`, `contract/authorized_pubkey.txt`, `deploy-*.log`, `bundle/`,
plus `contract/hp.cfg.override` and `contract/install.sh`, which `evdevkit`
writes into the contract folder while bundling.

## Requirements

- **Node.js 20+** and **evdevkit**: `npm i -g evdevkit`
- **A Xahau account with EVR** to pay for the lease. This is your tenant account.
- **A HotPocket management key**: `evdevkit keygen` prints a key pair.
- **git**, to clone this repo, and **jq** if you use `hub-check-external.sh`.

## Quick start

```bash
git clone git@github.com:<you>/xahau-hub-evernode.git
cd xahau-hub-evernode

cp .env.example .env && chmod 600 .env
#   EV_TENANT_SECRET=     secret of the account that pays for the lease
#   EV_USER_PRIVATE_KEY=  private key from `evdevkit keygen`
#   EV_XAHAUD_SERVER=     optional: your own Xahau node for evdevkit

./scripts/deploy.sh <host_r_address> 24      # 24 moments ≈ 24 hours
```

`deploy.sh` installs dependencies, writes `contract/authorized_pubkey.txt`,
runs `evdevkit acquire-and-deploy`, then saves:
- `instance.json`: instance name, pubkey, domain, ports
- `client/hub.json`: your settings, with this instance in `nodes`

Then bring xahaud up:

```bash
cd client
node hub-client.js status                  # contract answers? check cgroupMem / cgroupCpu
node hub-client.js configure hub.json      # render xahaud.cfg + validator list
node hub-client.js install                 # download + verify the binary
node hub-client.js dlstatus                # repeat until: state done, verified true
node hub-client.js start
node hub-client.js status                  # server_state: connected -> syncing -> full
node hub-client.js autostart on            # optional: restart xahaud if it dies
```

The client reads `../.env` and `../instance.json` itself, so you don't have to
export anything.

## Choosing a host

Use the **Evernode Host Discovery API** at
[api.onledger.net](https://api.onledger.net). It indexes every Evernode host
(resources, free slots, lease price, country, reachability) and is refreshed
continuously from the network.

### What an instance gets

A host splits its resources evenly across `maxInstances`. The API's `ramMb`,
`diskMb` and `cpuMicrosec` are **host totals**, so per instance:

| Resource | Formula |
|---|---|
| RAM | `ramMb / maxInstances` |
| Disk | `diskMb / maxInstances` |
| CPU cores | `cpuCount × (cpuMicrosec / 1,000,000) / maxInstances` |

`cpuMicrosec` is the share of the whole machine given to all instances, out of
1,000,000 (see Sashimono's `user-cgcreate.sh`). For example, `cpuMicrosec 800000`
on 8 cores with 3 instances gives each instance about 2.1 cores.

For a small xahaud hub (`nodeSize tiny`, 256-ledger history), plan on **2 GB
or more of RAM**, **1 core or more** and **10 GB or more of disk** per instance.
A hub ran at about 1.4 GB RSS.

### Find candidates

The API filters on host totals (`minRam`, `minDisk` in MB, `minSlots`,
`country`, `maxLease` in drops), so let it narrow the list, then work out the
per-instance figures with `jq`:

```bash
curl -s "https://api.onledger.net/hosts?active=true&minSlots=1&minRam=4096&minDisk=20480&sortBy=ramMb&sortDir=desc&limit=100&fields=address,domain,countryCode,availableInstances,maxInstances,ramMb,diskMb,cpuCount,cpuMicrosec,leaseDrops,usability_status" \
| jq -r '
  .hosts[] | select(.maxInstances > 0)
  | { address, domain, cc: .countryCode, free: .availableInstances,
      ram:   (.ramMb  / .maxInstances | floor),
      disk:  (.diskMb / .maxInstances | floor),
      cores: (.cpuCount * .cpuMicrosec / 1000000 / .maxInstances * 10 | floor / 10),
      evr:   ((.leaseDrops // 0) / 1000000),
      use:   (.usability_status // "-") }
  | select(.ram >= 2048 and .cores >= 1)
  | [.address, .domain, .cc, .free, "\(.ram)MB", "\(.disk)MB", "\(.cores)c", "\(.evr)EVR", .use] | @tsv' \
| column -t
```

Prefer hosts the API marks `usable`, meaning their ports were reachable when
scanned. Add `&country=AU` (any ISO code) to stay close to your peers.

Look at one host, or compare a few:

```bash
curl -s "https://api.onledger.net/hosts/<host_r_address>" | jq .
curl -s "https://api.onledger.net/hosts/compare?addresses=<addr1>,<addr2>" | jq .
```

The API page has the full endpoint list and an interactive query builder.

### Check what you actually got

After deploying, `node hub-client.js status` → `resources` shows the
instance's limits as seen from inside (see [Troubleshooting](#troubleshooting)
on `unlimited`).

## Configuration

### `client/hub.json`

Values in `hub.json.example`, which `deploy.sh` copies to `hub.json`:

| Field | Example | Meaning |
|---|---|---|
| `nodes` | from `instance.json` | `{ "<instance_pubkey>": { "gpTcpPort": <port> } }`. Nodes not listed are disabled. |
| `nodeSize` | `tiny` | xahaud `[node_size]`: `tiny` / `small` / `medium` / `large` / `huge` |
| `onlineDelete` | `256` | `[node_db] online_delete`: ledgers kept before rotation |
| `ledgerHistory` | `256` | `[ledger_history]` and `[fetch_depth]`; keep it at or below `onlineDelete` |
| `peersMax` | `12` | `[peers_max]` |
| `binUrl` | build.xahau.tech release | where the instance downloads xahaud |
| `binSha256` | matching hash | the binary must match this, or it's rejected |
| `validatorsFile` | `./validators-xahau.txt` | sent to the instance on `configure` |
| `autostart` | `false` | per-round watchdog (also `autostart on` / `autostart off`) |

Fields you leave out keep their stored value, or the contract's built-in
default the first time (`onlineDelete 512`, `ledgerHistory 256`, `peersMax 40`).

Apply a change:

```bash
node hub-client.js configure hub.json
node hub-client.js restart
node hub-client.js config        # shows the stored settings and the rendered xahaud.cfg
```

### `contract/xahaud.cfg.template`

The full xahaud config. The contract fills in `{{GP_TCP_PORT}}`, `{{RPC_PORT}}`,
`{{NODE_SIZE}}`, `{{ONLINE_DELETE}}`, `{{LEDGER_HISTORY}}`, `{{PEERS_MAX}}`,
`{{DB}}` and `{{LOG}}`. Use it for anything not in `hub.json`, such as
`[ips]` / `[ips_fixed]`, relay settings or `[peer_private]`.

The template lives in the contract, so after editing it:

```bash
node hub-client.js update                  # push app.js + template to the instance
node hub-client.js configure hub.json      # re-render xahaud.cfg from the new template
node hub-client.js restart
```

### `client/validators-xahau.txt`

The Xahau validator list publishers. It's sent on every `configure`.

## Logs

There are two sets of logs, both readable from your machine.

### xahaud

```bash
node hub-client.js log                # last 50 lines of debug.log
node hub-client.js log 200            # last 200 lines (up to 500)
node hub-client.js log 50 stdout      # xahaud's stdout/stderr: startup errors land here
```

The template sets xahaud's log level to `warning`. To see more while
debugging, change it at runtime (it reverts on restart):

```bash
node hub-client.js rpc log_level '{"severity":"info"}'
node hub-client.js log 100
node hub-client.js rpc log_level '{"severity":"warning"}'
```

### HotPocket / Evernode

```bash
node hub-client.js hplog                          # list log files visible in the instance
node hub-client.js hplog <file-from-list> 100     # tail one
```

This lists everything under the instance's `/contract/log`, newest first. That
covers HotPocket's own log and the contract's stdout/stderr, where watchdog
restarts and any `app.js` errors appear. Paths outside that folder are refused.

If the listing is empty, the host doesn't expose those files to the instance.
Host-side Sashimono logs are only ever visible to the host operator.

### Quick health check

```bash
node hub-client.js status
```

The useful fields:

| Field | Meaning |
|---|---|
| `server.server_state` | `full` is healthy; `connected` / `syncing` is still catching up |
| `server.peers` | 0 means it isn't connected to the network |
| `server.complete_ledgers` | `empty` until the first full ledger is in |
| `resources.rssMb` | xahaud's memory use |
| `resources.cpuSeconds` | CPU used so far; compare two calls a minute apart for the rate |
| `resources.cgroupMem` / `cgroupCpu` | the instance's limits as seen from inside |
| `resources.dbMb` / `diskFreeMb` | database size and room left |
| `evernode.lclAgeS` | seconds since the last HotPocket round; it should stay small |

## Extending the lease

An instance lives for the moments you paid for (1 moment ≈ 1 hour). When the
lease runs out, the host removes the instance and everything on it.

```bash
./scripts/extend.sh 24        # add 24 moments
```

That runs `evdevkit extend-instance <host> <instance-name> -m 24` from
`instance.json`, paid from `EV_TENANT_SECRET`. Extend well before expiry. A
lapsed instance can't be revived, only re-deployed with a full resync.

`deploy.sh` refuses to run while `instance.json` exists, so you can't
accidentally pay for a second instance. To deploy a replacement, move the old
file aside first (`mv instance.json instance.json.old`).

To extend several instances at once, evdevkit also takes a file of
`<host-address>:<instance-name>:<moments>` lines: `evdevkit extend <file>`.

## Updating

### xahaud version

1. Find the new release on build.xahau.tech and get its sha256:
   ```bash
   curl -fL -o xahaud-new "https://build.xahau.tech/<release>" && sha256sum xahaud-new
   ```
2. Put `binUrl` and `binSha256` in `client/hub.json`.
3. Apply:
   ```bash
   node hub-client.js configure hub.json
   node hub-client.js stop
   node hub-client.js install && node hub-client.js dlstatus     # until verified
   node hub-client.js start
   ```

The database is kept, so xahaud carries on from where it was. It's down for
the length of the download.

### Contract code (`app.js`, template)

```bash
# edit contract/app.js and/or contract/xahaud.cfg.template, then:
node hub-client.js update              # sends both; or name one: update app.js
node hub-client.js version             # confirms the new APP_VERSION is running
```

Inside the instance, each file is written to a temporary name and `app.js` is
syntax-checked with `node --check` before anything is replaced. A file that
fails the check, or any file other than `app.js` and `xahaud.cfg.template`,
is rejected and the running code is left untouched. HotPocket starts the
contract fresh every round, so new code runs from the next one.

`contract/index.js` can't be updated this way, on purpose. Changing it means
deploying a new instance.

## Command reference

| Command | Type | What it does |
|---|---|---|
| `configure hub.json` | consensus | store settings, enable this node, render xahaud.cfg, write validator list |
| `install` | consensus | start the binary download (detached, sha256-verified) |
| `start` / `stop` / `restart` | consensus | xahaud process control |
| `autostart on\|off` | consensus | per-round watchdog with 30 s backoff |
| `reserve <file>` | consensus | `peer_reservations_add` per line: `<node_pubkey> <description>` |
| `rpc <method> [json]` | consensus | xahaud admin RPC passthrough |
| `update [file ...]` | consensus | replace `app.js` / `xahaud.cfg.template` in the contract |
| `status` | read | process, server_info summary, resources, Evernode / HotPocket info |
| `config` | read | stored settings and the rendered xahaud.cfg |
| `version` | read | running `APP_VERSION` |
| `dlstatus` | read | download progress and verification |
| `log [n] [stdout]` | read | xahaud debug.log, or stdout |
| `hplog [file] [n]` | read | list or tail HotPocket / contract logs |
| `result` | read | this node's result for the last consensus command |

From outside your network you can check that the peer port is reachable:
`client/hub-check-external.sh <instance_ip> <gp_tcp_port>`.

## Troubleshooting

**`no nodes: set HUB_URLS or run scripts/deploy.sh`**: there's no
`instance.json`. Run `deploy.sh`, or set `HUB_URLS=wss://<domain>:<user_port>`.

**`unauthorized`**: the key in `.env` isn't the one baked in at deploy.
Commands only work with that exact key.

**`install` → `dlstatus` shows `sha256 mismatch`**: `binUrl` and `binSha256`
don't belong together. Check the hash again.

**`start` works but `running` turns false**: run `log 50 stdout`. It's usually
a config line xahaud rejects (after a template edit) or a missing library.

**Stuck at `connected` with `complete_ledgers: empty`**: check `peers` first.
Then compare `cpuSeconds` with `uptime` over a minute. If it's pinned at the
instance's CPU share, the host is too small.

**`cgroupMem` / `cgroupCpu` show `unlimited`**: the limit may be applied
on the host's user slice, where the container can't see it. `cpuSeconds` and
`rssMb` over time show what you really get.

**`no ack within 60s`**: HotPocket didn't finish a round in time. Check
`status` → `evernode.lclAgeS`, and `hplog` for HotPocket errors.

## Security notes

- `.env` holds your tenant secret and management key. It's git-ignored; keep it
  `chmod 600` and never commit it.
- The host operator has root on the machine your instance runs on and can read
  anything inside it. Don't put secrets you can't afford to lose on an instance
  you don't control.
- The xahaud binary is only ever used if its sha256 matches `binSha256`, so the
  download URL doesn't have to be trusted.
- xahaud's admin RPC listens on `127.0.0.1:5009` inside the instance only.
  Commands reach it through the contract, signed with your management key.
