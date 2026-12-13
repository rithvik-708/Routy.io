#!/usr/bin/env bash
# OpenCode field test (H-46): run OpenCode headless with routy/auto on the easy, medium and hard
# tasks, score each workspace with its hidden tests, then check the pass criteria (summarize.py).
#
#   ROUTY_API_KEY=... DATABASE_URL=postgres://... ./run.sh
#
# Environment:
#   ROUTY_API_KEY    required. Routy's API key (also used for the admin endpoints if no admin key).
#   DATABASE_URL     required by summarize.py: Routy's telemetry database (TELEMETRY_SINK=postgres).
#   ROUTY_BASE_URL   default http://127.0.0.1:4000/v1
#   TASKS            default "easy medium hard"
#   TASK_TIMEOUT_S   per task, default 1800
#   OUTPUT_LIMIT     OpenCode's limit.output for routy/auto (max_tokens), default 16384
#   RUN_ID           default: UTC timestamp. Results go to results/<RUN_ID>/ (git-ignored).
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROUTY_BASE_URL=${ROUTY_BASE_URL:-http://127.0.0.1:4000/v1}
TASKS=${TASKS:-"easy medium hard"}
TASK_TIMEOUT_S=${TASK_TIMEOUT_S:-1800}
OUTPUT_LIMIT=${OUTPUT_LIMIT:-16384}
RUN_ID=${RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)}
OUT="$HERE/results/$RUN_ID"
: "${ROUTY_API_KEY:?set ROUTY_API_KEY}"

for cmd in opencode node python3 curl perl; do
  command -v "$cmd" >/dev/null || { echo "run.sh: '$cmd' is required" >&2; exit 2; }
done
OPENCODE_VERSION=$(opencode --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n1)
[ -n "$OPENCODE_VERSION" ] || { echo "run.sh: cannot read the OpenCode version" >&2; exit 2; }
if ! curl -fsS "$ROUTY_BASE_URL/models" -H "authorization: Bearer $ROUTY_API_KEY" | grep -q '"auto"'; then
  echo "run.sh: Routy at $ROUTY_BASE_URL does not list the auto model (is it running, is the key right?)" >&2
  exit 2
fi

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
# Portable timeout (macOS has no coreutils timeout): SIGALRM after N seconds.
with_timeout() { local s=$1; shift; perl -e 'alarm shift; exec @ARGV' "$s" "$@"; }

mkdir -p "$OUT"
echo "field test $RUN_ID: OpenCode $OPENCODE_VERSION, Routy $ROUTY_BASE_URL, tasks: $TASKS"
for task in $TASKS; do
  src="$HERE/tasks/$task"
  [ -d "$src" ] || { echo "run.sh: unknown task '$task'" >&2; exit 2; }
  dir="$OUT/$task"
  ws="$dir/workspace"
  mkdir -p "$ws"
  cp -R "$src/workspace/." "$ws/"
  node "$HERE/opencode-config.mjs" "${OPENCODE_VERSION%%.*}" "$ROUTY_BASE_URL" "$OUTPUT_LIMIT" >"$ws/opencode.json"

  echo "[$task] running OpenCode (timeout ${TASK_TIMEOUT_S}s)..."
  started=$(now)
  set +e
  (cd "$ws" && with_timeout "$TASK_TIMEOUT_S" opencode run -m routy/auto "$(cat "$src/prompt.txt")") >"$dir/opencode.log" 2>&1
  exit_code=$?
  set -e
  # Requests still finishing (e.g. the background title request) are written shortly after exit.
  sleep 5
  ended=$(now)

  # Score a copy of the workspace with the hidden tests, which the agent never saw.
  ev="$dir/eval"
  mkdir -p "$ev"
  cp -R "$ws/." "$ev/"
  rm -rf "$ev/hidden" && mkdir "$ev/hidden"
  cp "$src"/hidden/*.test.mjs "$ev/hidden/"
  (cd "$ev" && node --test --test-reporter=tap 'hidden/*.test.mjs') >"$dir/hidden.tap" 2>&1 || true
  pass=$(grep -E '^# pass ' "$dir/hidden.tap" | awk '{print $3}' || true)
  fail=$(grep -E '^# fail ' "$dir/hidden.tap" | awk '{print $3}' || true)

  cat >"$dir/meta.json" <<JSON
{"task": "$task", "started": "$started", "ended": "$ended", "opencodeVersion": "$OPENCODE_VERSION", "exitCode": $exit_code, "hidden": {"pass": ${pass:-0}, "fail": ${fail:-0}}}
JSON
  echo "[$task] exit $exit_code, hidden tests ${pass:-0} passed / ${fail:-0} failed"
done

python3 "$HERE/summarize.py" "$OUT"
