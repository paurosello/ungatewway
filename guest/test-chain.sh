#!/bin/bash
# Mac-side proof of the guest stack: mockllm and the MCP servers <- agentgateway <- curl.
# Needs vendor/agentgateway-darwin-arm64 (downloads nothing).
# Uses override ports when 4000/4010/15000/15020/15021 are taken; stops only what it started.
# bash 3.2 compatible.

GUEST_DIR=$(cd "$(dirname "$0")" && pwd)
ROOT_DIR=$(dirname "$GUEST_DIR")
AGW_BIN="$ROOT_DIR/vendor/agentgateway-darwin-arm64"

[ -x "$AGW_BIN" ] || { echo "missing $AGW_BIN" >&2; exit 2; }

WORK=$(mktemp -d "${TMPDIR:-/tmp}/ungw-test.XXXXXX")
LOGS="$WORK/logs"

cleanup() {
  for f in "$LOGS"/*.pid; do
    [ -f "$f" ] || continue
    pid=$(cat "$f")
    kill "$pid" 2>/dev/null && echo "stopped $(basename "$f" .pid) (pid $pid)"
  done
  chmod -R u+w "$WORK" 2>/dev/null
  rm -rf "$WORK"
}
trap cleanup EXIT

port_busy() { lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }
free_port() { # free_port PREFERRED -> PREFERRED, or the first free port from 20000+offset
  p=$1
  if port_busy "$p"; then
    p=$((20000 + $1 % 10000))
    while port_busy "$p"; do p=$((p + 1)); done
  fi
  echo "$p"
}

LLM_PORT=$(free_port 4000)
MCP_PORT=$(free_port 4001)
MOCKLLM_PORT=$(free_port 4010)
ADMIN_ADDR="127.0.0.1:$(free_port 15000)"
STATS_ADDR="127.0.0.1:$(free_port 15020)"
READINESS_ADDR="127.0.0.1:$(free_port 15021)"
export ADMIN_ADDR STATS_ADDR READINESS_ADDR
echo "ports: llm=$LLM_PORT mcp=$MCP_PORT mockllm=$MOCKLLM_PORT admin=$ADMIN_ADDR stats=$STATS_ADDR readiness=$READINESS_ADDR"

# Config copy in a read-only directory (proves nothing is written next to the config).
mkdir -p "$WORK/config"
sed -e "s/^  port: 4000\$/  port: $LLM_PORT/" -e "s/^  port: 4001\$/  port: $MCP_PORT/" \
  -e "s#127.0.0.1:4010#127.0.0.1:$MOCKLLM_PORT#" -e "s#/opt/playground/mcp/#$GUEST_DIR/mcp/#" \
  -e "s#sqlite:///tmp/playground/logs.db#sqlite://$LOGS/logs.db#" \
  "$GUEST_DIR/agentgateway/config.yaml" > "$WORK/config/config.yaml"
chmod a-w "$WORK/config"

# The page origin start.sh puts into the CORS policies (not the config's default).
ORIGIN="http://127.0.0.1:18787"

PASS=0; FAIL=0
result() { # result NAME OK(0|1) DETAIL
  if [ "$2" = 0 ]; then PASS=$((PASS + 1)); echo "PASS  $1  $3"; else FAIL=$((FAIL + 1)); echo "FAIL  $1  $3"; fi
}
gw_hits() { grep -c "route=internal/llm:request endpoint=127.0.0.1:$MOCKLLM_PORT" "$LOGS/agentgateway.log" 2>/dev/null; }
API="http://127.0.0.1:$LLM_PORT/v1/chat/completions"

echo "--- start.sh"
PLAYGROUND_DIR="$GUEST_DIR" AGENTGATEWAY_BIN="$AGW_BIN" AGENTGATEWAY_CONFIG="$WORK/config/config.yaml" \
PLAYGROUND_LOG_DIR="$LOGS" LLM_PORT="$LLM_PORT" MOCKLLM_PORT="$MOCKLLM_PORT" PLAYGROUND_WAIT_SECS=30 \
PLAYGROUND_ORIGIN="$ORIGIN" sh "$GUEST_DIR/start.sh"
rc=$?
result start.sh "$rc" "exit=$rc"
[ "$rc" = 0 ] || exit 1
echo "--- start.sh again (idempotency)"
PLAYGROUND_DIR="$GUEST_DIR" AGENTGATEWAY_BIN="$AGW_BIN" AGENTGATEWAY_CONFIG="$WORK/config/config.yaml" \
PLAYGROUND_LOG_DIR="$LOGS" LLM_PORT="$LLM_PORT" MOCKLLM_PORT="$MOCKLLM_PORT" \
  sh "$GUEST_DIR/start.sh" > "$WORK/second.txt" 2>&1
rc=$?; cat "$WORK/second.txt"
n=$(grep -c 'already up' "$WORK/second.txt")
[ "$rc" = 0 ] && [ "$n" = 2 ]; result idempotent $? "exit=$rc already_up=$n"
[ ! -e "$WORK/config/config.session.key" ]; result no-session-key-file $? "config dir is read-only; no config.session.key written"

echo "--- (a) non-streaming"
NONCE="nonce-a-$$"
before=$(gw_hits)
out=$(curl -sS --max-time 10 "$API" -H 'content-type: application/json' \
  -d "{\"model\":\"anything\",\"messages\":[{\"role\":\"user\",\"content\":\"hello $NONCE\"}]}")
echo "$out"
after=$(gw_hits)
echo "$out" | grep -q "$NONCE" && echo "$out" | grep -q '"object":"chat.completion"' && [ "$after" -gt "$before" ]
result a-non-streaming $? "gateway log lines $before -> $after"

echo "--- (b) streaming SSE"
NONCE="nonce-b-$$"
before=$(gw_hits)
curl -sSN --max-time 15 "$API" -H 'content-type: application/json' \
  -d "{\"model\":\"mock-gpt\",\"stream\":true,\"stream_options\":{\"include_usage\":true},\"messages\":[{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"stream $NONCE\"}]}]}" \
  > "$WORK/sse.txt"
after=$(gw_hits)
head -3 "$WORK/sse.txt"; echo "..."; tail -4 "$WORK/sse.txt"
summary=$(node -e '
  const lines = require("fs").readFileSync(process.argv[1], "utf8").split("\n").filter(l => l.startsWith("data: "));
  let text = "", usage = false, done = false, n = 0;
  for (const l of lines) {
    const d = l.slice(6);
    if (d === "[DONE]") { done = true; continue; }
    const j = JSON.parse(d); n++;
    if (j.usage) usage = true;
    for (const c of j.choices || []) text += (c.delta && c.delta.content) || "";
  }
  console.log(JSON.stringify({ chunks: n, usage, done, text }));
' "$WORK/sse.txt")
echo "$summary"
echo "$summary" | grep -q "$NONCE" && echo "$summary" | grep -q '"usage":true,"done":true' \
  && [ "$(echo "$summary" | sed 's/.*"chunks":\([0-9]*\).*/\1/')" -ge 5 ] && [ "$after" -gt "$before" ]
result b-streaming $? "gateway log lines $before -> $after"

echo "--- (c) CORS for the admin UI's playgrounds (origin $ORIGIN)"
grep -q "allowOrigins: \[\"$ORIGIN\"\]" "$LOGS/config.yaml" && ! grep -q 'localhost:8787' "$LOGS/config.yaml"
result c-config-origin $? "$LOGS/config.yaml names the page's origin"
h=$(curl -sS --max-time 10 -o /dev/null -D - "http://127.0.0.1:$LLM_PORT/v1/models" -H "origin: $ORIGIN" | tr -d '\r')
echo "$h" | grep -qi "^access-control-allow-origin: $ORIGIN\$"
result c-llm-cors $? "LLM listener allows the origin"

echo "--- (d) MCP through the gateway"
MCP="http://127.0.0.1:$MCP_PORT/mcp"
mcp_post() { # mcp_post BODY [SESSION] -> response headers and body
  if [ -n "$2" ]; then set -- "$1" -H "mcp-session-id: $2"; fi
  body=$1; shift
  curl -sS --max-time 60 -D - "$MCP" -H "origin: $ORIGIN" -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' "$@" -d "$body" | tr -d '\r'
}
out=$(mcp_post '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test-chain","version":"1"}}}')
SID=$(echo "$out" | sed -n 's/^mcp-session-id: //p' | head -1)
echo "$out" | grep -qi "^access-control-allow-origin: $ORIGIN\$" && echo "$out" | grep -qi '^access-control-expose-headers:.*mcp-session-id' && [ -n "$SID" ]
result d-mcp-initialize $? "session ${SID:-none}, Mcp-Session-Id exposed to the origin"
mcp_post '{"jsonrpc":"2.0","method":"notifications/initialized"}' "$SID" >/dev/null
out=$(mcp_post '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' "$SID")
n=0; for t in calculator_add calculator_multiply guest_uname guest_memory; do echo "$out" | grep -q "\"name\":\"$t\"" && n=$((n + 1)); done
[ "$n" = 4 ]; result d-mcp-tools-list $? "$n of 4 tools listed"
out=$(mcp_post '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"calculator_add","arguments":{"a":40,"b":2}}}' "$SID")
echo "$out" | grep -q '"text":"42"'
result d-mcp-tools-call $? "calculator_add(40, 2): $(echo "$out" | sed -n 's/^data: //p' | head -1 | cut -c1-120)"

echo "--- (e) observability"
rows=$(sqlite3 "$LOGS/logs.db" 'select count(*) from request_logs' 2>/dev/null)
[ "${rows:-0}" -ge 2 ]; result e-request-logs $? "request_logs rows: ${rows:-none} (the admin UI's Logs and Analytics pages)"
m=$(curl -sS --max-time 10 "http://$STATS_ADDR/metrics")
echo "$m" | grep -q '^agentgateway_.*gen_ai' && echo "$m" | grep -q '^agentgateway_mcp'
result e-metrics $? "metrics: $(echo "$m" | grep -c '^agentgateway_') agentgateway_ samples, LLM and MCP series present"
grep -q 'protocol=mcp mcp.method.name=tools/call' "$LOGS/agentgateway.log"
result e-mcp-access-log $? "the gateway's log has the MCP tool call"

echo "--- summary: $PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]
