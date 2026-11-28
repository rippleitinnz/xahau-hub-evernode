#!/usr/bin/env bash
# extend.sh <moments>: extend the lease of the instance in instance.json.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MOMENTS="${1:?usage: extend.sh <moments>}"
set -a; source "$ROOT/.env"; set +a
: "${EV_TENANT_SECRET:?EV_TENANT_SECRET not set in .env}"
HOST=$(node -p "require('$ROOT/instance.json').host")
NAME=$(node -p "require('$ROOT/instance.json').name")
echo "extending $NAME on $HOST by $MOMENTS moments"
evdevkit extend-instance "$HOST" "$NAME" -m "$MOMENTS"
