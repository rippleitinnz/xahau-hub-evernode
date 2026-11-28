#!/usr/bin/env bash
# hub-check-external.sh: run from OUTSIDE (e.g. chris-xahau1 or a box in NZ).
# Proves the hub's peer port is inbound-reachable and actually answering as xahaud.
# Usage: ./hub-check-external.sh <host_ip> <gp_tcp_port>
set -u
HOST="$1"; PORT="$2"

echo "== TCP connect =="
timeout 5 bash -c "</dev/tcp/$HOST/$PORT" && echo "open" || { echo "CLOSED: gp port not inbound-mapped"; exit 1; }

echo "== /health (peer port, TLS) =="
curl -sk -m 10 "https://$HOST:$PORT/health" ; echo

echo "== /crawl summary =="
curl -sk -m 10 "https://$HOST:$PORT/crawl" | jq '{
  version: .server.build_version,
  state: .server.server_state,
  ledgers: .server.complete_ledgers,
  peer_count: (.overlay.active | length)
}'

echo "== RTT samples (TCP handshake, 10x) =="
for i in $(seq 10); do
  curl -sk -o /dev/null -m 5 -w '%{time_connect}\n' "https://$HOST:$PORT/health"
done | awk '{s+=$1; if(min==""||$1<min)min=$1; if($1>max)max=$1} END{printf "min %.1fms avg %.1fms max %.1fms\n",min*1000,s/NR*1000,max*1000}'
