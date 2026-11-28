#!/usr/bin/env bash
# deploy.sh <host_address> [moments]
# Acquire ONE Evernode instance on <host_address> with your tenant account and
# deploy the xahau-hub contract to it, using evdevkit only.
#
# Needs .env in the repo root (see .env.example):
#   EV_TENANT_SECRET     Xahau account secret that pays for and owns the lease
#   EV_USER_PRIVATE_KEY  HotPocket management key (evdevkit keygen)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOST="${1:?usage: deploy.sh <host_address> [moments]}"
MOMENTS="${2:-24}"

[ -f "$ROOT/.env" ] || { echo "missing $ROOT/.env (copy .env.example)"; exit 1; }
set -a; source "$ROOT/.env"; set +a
: "${EV_TENANT_SECRET:?EV_TENANT_SECRET not set in .env}"
: "${EV_USER_PRIVATE_KEY:?EV_USER_PRIVATE_KEY not set in .env}"
command -v evdevkit >/dev/null || { echo "evdevkit not installed (npm i -g evdevkit)"; exit 1; }

if [ -f "$ROOT/instance.json" ]; then
  echo "instance.json already exists. Move it aside first if you really want a second instance."
  exit 1
fi

echo "== installing dependencies"
(cd "$ROOT/contract" && npm install --omit=dev --no-audit --no-fund)
(cd "$ROOT/client" && npm install --no-audit --no-fund)

echo "== writing contract/authorized_pubkey.txt from EV_USER_PRIVATE_KEY"
PUB=$(cd "$ROOT/client" && node -e '
  const HP = require("hotpocket-js-client");
  HP.generateKeys(process.env.EV_USER_PRIVATE_KEY).then(k => console.log(Buffer.from(k.publicKey).toString("hex")));')
echo "$PUB" > "$ROOT/contract/authorized_pubkey.txt"
echo "   management pubkey: $PUB"

node --check "$ROOT/contract/index.js"
node --check "$ROOT/contract/app.js"

export EV_HP_INIT_CFG_PATH="$ROOT/contract/hp.init.cfg.json"
export EV_HP_OVERRIDE_CFG_PATH="$ROOT/contract/hp.cfg.override.json"

LOG="$ROOT/deploy-$(date +%Y%m%d_%H%M%S).log"
echo "== evdevkit acquire-and-deploy on $HOST for $MOMENTS moments (log: $LOG)"
evdevkit acquire-and-deploy "$ROOT/contract" /usr/bin/node "$HOST" -a index.js -m "$MOMENTS" 2>&1 | tee "$LOG"

node "$ROOT/scripts/parse-instance.js" "$LOG" "$ROOT/instance.json" "$HOST"
node "$ROOT/scripts/write-hub-json.js"

echo
echo "Deployed. Next:"
echo "  cd $ROOT/client"
echo "  node hub-client.js status"
echo "  node hub-client.js configure hub.json"
echo "  node hub-client.js install && node hub-client.js dlstatus"
echo "  node hub-client.js start"
