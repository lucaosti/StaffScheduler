#!/usr/bin/env bash
# Runs a list of solver-scaling cells, one fresh process per run.
#
# Usage: run-sweep.sh <cells-file>
#   Each non-comment line of <cells-file> is one run:
#     <engine> <workers> <employees> <days> <seed> [time-limit|default] [profile]
#   e.g. "cpsat 8 500 28 1 default units". List cells in ascending size: when
#   every run of a size fails, larger sizes of the same series are skipped
#   (see below).
#
# Environment:
#   COMMIT        label written to every row (required; use the commit sha)
#   RESULTS_DIR   where solver-scaling.csv, failures.csv, traces/ and
#                 instances/ go (default: ./results)
#   RUN_TIMEOUT   hard wall-clock cap per run in seconds (default 3600); the
#                 whole process group is killed, Python child included
#   NODE_HEAP_MB  V8 old-space limit for the Node process (default 16384)
#
# Must be run with the backend's dependencies installed and python3 (with
# OR-Tools) on PATH — inside the project's toolchain container.
set -uo pipefail

CELLS=${1:?usage: run-sweep.sh <cells-file>}
: "${COMMIT:?set COMMIT to the commit label}"
RESULTS_DIR=${RESULTS_DIR:-./results}
RUN_TIMEOUT=${RUN_TIMEOUT:-3600}
NODE_HEAP_MB=${NODE_HEAP_MB:-16384}
BACKEND_DIR=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$RESULTS_DIR"
CSV=$RESULTS_DIR/solver-scaling.csv
FAILURES=$RESULTS_DIR/failures.csv
[ -f "$FAILURES" ] || echo "commit,engine,workers,employees,days,seed,time_limit_s,profile,outcome,exit_code,elapsed_s,detail" >"$FAILURES"

run_one() { # engine workers employees days seed limit profile -> sets OUTCOME
  local engine=$1 workers=$2 employees=$3 days=$4 seed=$5 limit=$6 profile=$7
  local extra=() log rc start elapsed
  [ "$limit" != default ] && extra=(--time-limit "$limit")
  log=$(mktemp)
  start=$(date +%s)
  # setsid: own process group, so a timeout kills Node AND its python3 child.
  (cd "$BACKEND_DIR" && NODE_OPTIONS="--max-old-space-size=$NODE_HEAP_MB" exec setsid \
    npx --no-install ts-node --transpile-only benchmarks/solver-scaling/run.ts \
    --engine "$engine" --workers "$workers" --employees "$employees" --days "$days" --seed "$seed" \
    --profile "$profile" --commit "$COMMIT" --csv "$CSV" \
    --trace-dir "$RESULTS_DIR/traces" --instance-dir "$RESULTS_DIR/instances" "${extra[@]}") >"$log" 2>&1 &
  local pid=$!
  (sleep "$RUN_TIMEOUT" && kill -KILL -- -"$pid" 2>/dev/null) &
  local watcher=$!
  wait "$pid"; rc=$?
  kill "$watcher" 2>/dev/null; wait "$watcher" 2>/dev/null
  elapsed=$(( $(date +%s) - start ))
  tail -n 1 "$log"
  if [ "$rc" -ne 0 ]; then
    # No CSV row was written (killed, out of memory, uncaught error): record why.
    local outcome=crash detail
    [ "$rc" -eq 137 ] && outcome=killed
    [ "$elapsed" -ge "$RUN_TIMEOUT" ] && outcome=timeout
    detail=$(grep -m1 -E 'heap out of memory|Invalid string length|RangeError|Error' "$log" | tr -d ',"' | cut -c1-200)
    echo "$COMMIT,$engine,$workers,$employees,$days,$seed,$limit,$profile,$outcome,$rc,$elapsed,$detail" >>"$FAILURES"
    OUTCOME=fail
  elif grep -qE ' (DEGRADED|CRASH) ' "$log"; then
    OUTCOME=fail
  else
    OUTCOME=ok
  fi
  rm -f "$log"
}

# Warm-up, not recorded: the first process on a node pays cold file-system
# caches for node_modules and the ortools shared libraries.
(cd "$BACKEND_DIR" && npx --no-install ts-node --transpile-only benchmarks/solver-scaling/run.ts \
  --engine cpsat --workers 1 --employees 10 --days 7 --seed 0 --commit warmup --csv /dev/null >/dev/null 2>&1)

# A series is every cell sharing engine, workers, days, limit and profile.
# When all runs of one size failed, larger sizes of that series cannot do
# better and only burn the allocation, so they are skipped and logged.
declare -A size_runs size_fails dead
while read -r engine workers employees days seed limit profile; do
  [[ -z "${engine:-}" || "$engine" == \#* ]] && continue
  limit=${limit:-default}; profile=${profile:-units}
  series="$engine/$workers/$days/$limit/$profile"
  if [ -n "${dead[$series]:-}" ]; then
    echo "$COMMIT,$engine,$workers,$employees,$days,$seed,$limit,$profile,skipped,,0,all runs at ${dead[$series]} employees failed" >>"$FAILURES"
    continue
  fi
  run_one "$engine" "$workers" "$employees" "$days" "$seed" "$limit" "$profile"
  key="$series/$employees"
  size_runs[$key]=$(( ${size_runs[$key]:-0} + 1 ))
  [ "$OUTCOME" = fail ] && size_fails[$key]=$(( ${size_fails[$key]:-0} + 1 ))
  # Three failures out of three at a size closes the series.
  if [ "${size_fails[$key]:-0}" -ge 3 ] && [ "${size_fails[$key]}" -eq "${size_runs[$key]}" ]; then
    dead[$series]=$employees
  fi
done <"$CELLS"
