#!/bin/sh
# Start mockllm (127.0.0.1:4010) and agentgateway (LLM listener 127.0.0.1:4000) in the
# background, wait until both answer, print one line per service. Idempotent: a service
# whose port already answers is left alone. POSIX sh (busybox ash compatible).
#
# Env overrides (defaults in brackets):
#   PLAYGROUND_DIR      directory holding mockllm/ and agentgateway/ [directory of this script]
#   AGENTGATEWAY_BIN    agentgateway binary [$PLAYGROUND_DIR/bin/agentgateway]
#   AGENTGATEWAY_CONFIG config file [$PLAYGROUND_DIR/agentgateway/config.yaml]
#   PLAYGROUND_LOG_DIR  logs and pidfiles [/tmp/playground]
#   NODE_BIN            node executable [node]
#   LLM_PORT            port agentgateway's config listens on, used for the probe [4000]
#   MOCKLLM_PORT        mockllm port (passed to server.mjs too) [4010]
#   PLAYGROUND_WAIT_SECS seconds to wait for each service [90]
#   SESSION_KEY         64 hex chars; generated per start if unset, so agentgateway never
#                       writes config.session.key next to a read-only config
#   PLAYGROUND_ORIGIN   origin of the web page that shows the admin UI [http://localhost:8787];
#                       it replaces http://localhost:8787 in the config's CORS policies
# agentgateway runs a copy of the config, $PLAYGROUND_LOG_DIR/config.yaml, written on the
# first start only: it is writable, so the admin UI can save changes to it.
# Always set: IPV6_ENABLED=false (the guest has no IPv6; agentgateway dies without it).
# ADMIN_ADDR / STATS_ADDR / READINESS_ADDR are passed through to agentgateway if set
# (defaults 127.0.0.1:15000, 0.0.0.0:15020, 0.0.0.0:15021).

if [ -z "${PLAYGROUND_DIR:-}" ]; then
  PLAYGROUND_DIR=$(cd "$(dirname "$0")" 2>/dev/null && pwd)
  [ -f "$PLAYGROUND_DIR/mockllm/server.mjs" ] || PLAYGROUND_DIR=/opt/playground
fi
AGENTGATEWAY_BIN=${AGENTGATEWAY_BIN:-$PLAYGROUND_DIR/bin/agentgateway}
AGENTGATEWAY_CONFIG=${AGENTGATEWAY_CONFIG:-$PLAYGROUND_DIR/agentgateway/config.yaml}
LOG_DIR=${PLAYGROUND_LOG_DIR:-/tmp/playground}
NODE_BIN=${NODE_BIN:-node}
LLM_PORT=${LLM_PORT:-4000}
MOCKLLM_PORT=${MOCKLLM_PORT:-4010}
WAIT_SECS=${PLAYGROUND_WAIT_SECS:-90}
IPV6_ENABLED=false
export IPV6_ENABLED MOCKLLM_PORT

mkdir -p "$LOG_DIR" || { echo "cannot create $LOG_DIR" >&2; exit 1; }

# http_ok URL: succeeds when URL answers with a 2xx. Uses curl, then wget, then node.
http_ok() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS -o /dev/null --max-time 3 "$1" 2>/dev/null
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O /dev/null -T 3 "$1" 2>/dev/null
  else
    "$NODE_BIN" -e 'fetch(process.argv[1]).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))' "$1" 2>/dev/null
  fi
}

nap() { sleep 0.25 2>/dev/null || sleep 1; }

session_key() {
  k=$(od -An -tx1 -N32 /dev/urandom 2>/dev/null | tr -d ' \n')
  if [ ${#k} -ne 64 ]; then
    k=$("$NODE_BIN" -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))')
  fi
  printf '%s' "$k"
}

# start_service NAME PROBE_URL CMD...: start CMD unless PROBE_URL already answers, then wait.
start_service() {
  name=$1; url=$2; shift 2
  log="$LOG_DIR/$name.log"; pidfile="$LOG_DIR/$name.pid"
  if http_ok "$url"; then
    pid=$(cat "$pidfile" 2>/dev/null)
    printf '%-13s already up  %s  pid %s  log %s\n' "$name" "$url" "${pid:-?}" "$log"
    return 0
  fi
  # Decide-and-spawn under a short mkdir lock so concurrent runs never start a duplicate.
  lock="$LOG_DIR/$name.lock"; tries=0
  until mkdir "$lock" 2>/dev/null; do
    tries=$((tries + 1)); [ "$tries" -gt 20 ] && break  # stale lock: proceed without it
    nap
  done
  pid=$(cat "$pidfile" 2>/dev/null)
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    echo "$name: pid $pid from an earlier start is still starting; waiting for it" >&2
  else
    echo "=== $(date) starting: $*" >>"$log"
    nohup "$@" >>"$log" 2>&1 </dev/null &
    pid=$!
    echo "$pid" >"$pidfile"
  fi
  rmdir "$lock"
  deadline=$(( $(date +%s) + WAIT_SECS ))
  while :; do
    if http_ok "$url"; then
      printf '%-13s up          %s  pid %s  log %s\n' "$name" "$url" "$pid" "$log"
      return 0
    fi
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "$name: process $pid exited before answering on $url" >&2; break
    fi
    if [ "$(date +%s)" -ge "$deadline" ]; then
      echo "$name: no answer on $url after ${WAIT_SECS}s (pid $pid still running)" >&2; break
    fi
    nap
  done
  echo "--- last lines of $log:" >&2
  tail -n 20 "$log" >&2
  return 1
}

[ -f "$PLAYGROUND_DIR/mockllm/server.mjs" ] || { echo "missing $PLAYGROUND_DIR/mockllm/server.mjs" >&2; exit 1; }
[ -x "$AGENTGATEWAY_BIN" ] || { echo "agentgateway binary not executable: $AGENTGATEWAY_BIN" >&2; exit 1; }
[ -f "$AGENTGATEWAY_CONFIG" ] || { echo "missing $AGENTGATEWAY_CONFIG" >&2; exit 1; }

if [ -z "${SESSION_KEY:-}" ]; then SESSION_KEY=$(session_key); fi
export SESSION_KEY

# The config agentgateway runs: a writable copy with the page's origin in the CORS policies.
ORIGIN=${PLAYGROUND_ORIGIN:-http://localhost:8787}
case $ORIGIN in
  http://*|https://*) ;;
  *) echo "PLAYGROUND_ORIGIN is not an http(s) origin: $ORIGIN" >&2; exit 1 ;;
esac
case $ORIGIN in
  *[!A-Za-z0-9.:/_-]*) echo "PLAYGROUND_ORIGIN has unexpected characters: $ORIGIN" >&2; exit 1 ;;
esac
RUN_CONFIG="$LOG_DIR/config.yaml"
if [ ! -f "$RUN_CONFIG" ]; then
  sed "s#http://localhost:8787#$ORIGIN#g" "$AGENTGATEWAY_CONFIG" >"$RUN_CONFIG.tmp" \
    && mv "$RUN_CONFIG.tmp" "$RUN_CONFIG" || { echo "cannot write $RUN_CONFIG" >&2; exit 1; }
fi

start_service mockllm "http://127.0.0.1:$MOCKLLM_PORT/health" \
  "$NODE_BIN" "$PLAYGROUND_DIR/mockllm/server.mjs" || exit 1
start_service agentgateway "http://127.0.0.1:$LLM_PORT/v1/models" \
  "$AGENTGATEWAY_BIN" -f "$RUN_CONFIG" || exit 1
exit 0
