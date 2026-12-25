# Singularity/Apptainer instance driver for run.sh (sourced, not executed):
# the same scenarios on a host with no Docker daemon, typically a batch node.
# The interface is the one documented in driver-compose.sh.
#
# Every service is a named instance on the loopback interface:
#   db        mysqld (the MySQL image), data on LOAD_WORK
#   redis     redis-server (the Redis image), RDB on LOAD_WORK
#   backend-N node backend/dist/index.js (the toolchain image), under a
#             restart loop standing in for compose's `restart: unless-stopped`
#   lb        nginx with the proxy directives of ops/nginx/backend-lb.conf
# Stopping an instance is the outage; starting it again is the recovery — the
# same two events the compose driver produces with docker stop/start.
#
# Settings (environment):
#   TOOLCHAIN_SIF MYSQL_SIF REDIS_SIF NGINX_SIF K6_SIF   image files (required);
#       MYSQL/REDIS/NGINX/K6 must be the tags compose.yml names
#   LOAD_SRC        repository root with node_modules installed and
#                   packages/shared + backend built (default: this checkout)
#   LOAD_WORK       scratch directory for data and logs (default: TMPDIR)
#   LOAD_PORT_BASE  first of the loopback ports used (default 31000); give
#                   concurrent runs on one host disjoint ranges of 20
#   LOAD_DB_BUFFER  MySQL buffer pool (default 1G)
#   SIF_CMD         singularity (default) or apptainer
#   LOAD_READY_TIMEOUT_S  how long a service may take to answer (default
#                   600; 180 proved too short on a node starting several
#                   stacks at once)
#
# WHAT DIFFERS FROM COMPOSE, deliberately and only here:
#   - no per-service CPU/memory caps (no cgroup delegation is assumed); the
#     batch allocation is the cap, and run.env records it;
#   - the load balancer lists the replicas as a static upstream instead of
#     resolving the `backend` name through Docker DNS — the proxy directives
#     themselves are read from ops/nginx/backend-lb.conf at start-up, so a
#     change there reaches both drivers;
#   - the toolchain image carries Python and OR-Tools, so `generate` runs the
#     CP-SAT engine here, where the production backend image degrades to the
#     greedy engine (#734); generate.csv records which engine ran.
#
# Author: Luca Ostinelli

SIF_CMD="${SIF_CMD:-singularity}"
SRC="${LOAD_SRC:-$(cd "$HERE/../../.." && pwd)}"
WORK="${LOAD_WORK:-${TMPDIR:-/tmp}/load-$$}"
PORT_BASE="${LOAD_PORT_BASE:-31000}"
DB_PORT=$PORT_BASE
REDIS_PORT=$((PORT_BASE + 1))
LB_PORT=$((PORT_BASE + 2))
PREFIX="load$PORT_BASE"
DB_PASSWORD=load

for sif in TOOLCHAIN_SIF MYSQL_SIF REDIS_SIF NGINX_SIF K6_SIF; do
  [ -n "${!sif:-}" ] && [ -f "${!sif}" ] || { echo "driver-instances: $sif is not set to an image file" >&2; exit 2; }
done

backend_port() { echo $((PORT_BASE + 10 + $1)); }

S() { "$SIF_CMD" "$@"; }

# The toolchain, for one-shot commands in backend/ (migrations, seed, checker).
tc() {
  S exec --cleanenv -B "$SRC" -B "$WORK" -B "$RESULTS_DIR:/results" --pwd "$SRC/backend" \
    --env DB_HOST=127.0.0.1 --env DB_PORT="$DB_PORT" --env DB_USER=root --env DB_PASSWORD="$DB_PASSWORD" \
    --env LOAD_PEOPLE="$LOAD_PEOPLE" --env LOAD_YEARS="$LOAD_YEARS" \
    --env DB_NAME=staff_scheduler --env NODE_ENV=development --env LOG_FILE="$WORK/tools.log" \
    --env DATABASE_URL="mysql://root:$DB_PASSWORD@127.0.0.1:$DB_PORT/staff_scheduler" \
    "$TOOLCHAIN_SIF" "$@"
}

driver_describe() {
  echo "host_cpus=$(nproc 2>/dev/null || echo unknown)"
  echo "allocated_cpus=${SLURM_CPUS_PER_TASK:-unknown}"
  echo "allocated_mem_mb=${SLURM_MEM_PER_NODE:-${SLURM_MEM_PER_CPU:-unknown}}"
  echo "runtime=$("$SIF_CMD" --version 2>/dev/null | head -1)"
}

start_instance() { S instance start -B "$SRC" -B "$WORK" "$1" "$PREFIX-$2" >/dev/null; }
in_instance() { local name="$1"; shift; S exec "instance://$PREFIX-$name" "$@"; }

# WHY THE DAEMON'S PIDS ARE TRACKED SEPARATELY. A daemon is started with
# `exec instance://…`: it joins the instance's namespaces, but on the host it
# is a descendant of that exec launcher, not of the instance's init. Signalling
# the instance alone is therefore not enough — a first chaos run showed
# `instance stop --signal KILL` leaving mysqld alive and holding its port, and
# SIGSTOP sent to the instance's init freezing nothing. So the launcher's PID
# is remembered and every fault is delivered to it and its descendants.
remember() { mkdir -p "$WORK/pids" && echo "$2" >"$WORK/pids/$1"; }

daemon_pids() {
  local root
  root="$(cat "$WORK/pids/$1" 2>/dev/null)" || return 0
  [ -n "$root" ] || return 0
  ps -e -o pid=,ppid= | awk -v root="$root" '
    { parent[$1] = $2 }
    END { for (p in parent) { q = p; while (q in parent && q != root && q != 1) q = parent[q]; if (q == root) print p } }'
}

any_alive() {
  local p
  for p in "$@"; do kill -0 "$p" 2>/dev/null && return 0; done
  return 1
}

# stop: SIGTERM, up to 60 s to exit cleanly, then SIGKILL — `docker stop`'s
# contract. kill: SIGKILL at once. Either way the instance goes too.
stop_instance() {
  local name="$1" signal="${2:-TERM}" pids waited=0
  pids="$(daemon_pids "$name")"
  # `|| true` throughout: a process may already be gone, and under `set -e` a
  # failed kill at the end of an && list would abort the whole run.
  [ -n "$pids" ] && { echo "$pids" | xargs -r kill "-$signal" 2>/dev/null || true; }
  while [ "$waited" -lt 60 ] && any_alive $pids; do
    sleep 1
    waited=$((waited + 1))
  done
  [ -n "$pids" ] && { echo "$pids" | xargs -r kill -KILL 2>/dev/null || true; }
  S instance stop --signal KILL "$PREFIX-$name" >/dev/null 2>&1 || true
  rm -f "$WORK/pids/$name"
}

wait_for() {
  local what="$1" waited=0
  shift
  until "$@" >/dev/null 2>&1; do
    sleep 1
    waited=$((waited + 1))
    if [ "$waited" -gt "${LOAD_READY_TIMEOUT_S:-600}" ]; then
      echo "$what not ready within ${LOAD_READY_TIMEOUT_S:-600} s" >&2
      return 1
    fi
  done
}

MYSQL_OPTS=()
mysql_opts() {
  local m="$WORK/mysql"
  MYSQL_OPTS=(--no-defaults --datadir="$m/data" --socket="$m/sock" --pid-file="$m/pid" --tmpdir="$m/tmp"
    --secure-file-priv="$m/files" --port="$DB_PORT" --bind-address=127.0.0.1 --mysqlx=OFF --skip-log-bin
    --log-error="$m/error.log" --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci
    --innodb-buffer-pool-size="${LOAD_DB_BUFFER:-1G}" --max-connections=500 --innodb-use-native-aio=OFF)
}
mysql_ping() { in_instance db mysqladmin --socket="$WORK/mysql/sock" -uroot -p"$DB_PASSWORD" ping; }

start_db() {
  start_instance "$MYSQL_SIF" db
  in_instance db mysqld "${MYSQL_OPTS[@]}" >>"$WORK/mysql/stdout.log" 2>&1 &
  remember db $!
  wait_for mysql mysql_ping
}

start_redis() {
  start_instance "$REDIS_SIF" redis
  # Default persistence (RDB on shutdown) into LOAD_WORK, so a stop/start keeps
  # what Redis held — as a stopped and restarted container does.
  in_instance redis redis-server --port "$REDIS_PORT" --bind 127.0.0.1 --dir "$WORK/redis" \
    --maxmemory 256mb --maxmemory-policy noeviction >>"$WORK/redis/stdout.log" 2>&1 &
  remember redis $!
  wait_for redis in_instance redis redis-cli -p "$REDIS_PORT" ping
}

start_backend() {
  local i="$1" port dir
  port="$(backend_port "$i")"
  dir="$WORK/backend-$i"
  mkdir -p "$dir"
  start_instance "$TOOLCHAIN_SIF" "backend-$i"
  # The loop stands in for `restart: unless-stopped`: a process that exits on
  # its own is started again and the exit is appended to exits.csv — the
  # crash signal for #825. Stopping the instance ends the loop with it.
  S exec --cleanenv --env-file "$WORK/backend.env" --env PORT="$port" --env LOG_FILE="$dir/app.log" \
    "instance://$PREFIX-backend-$i" bash -c \
    "cd '$SRC/backend'; while true; do node dist/index.js; rc=\$?; echo \"\$(date +%s%3N),exit,\$rc\" >>'$dir/exits.csv'; sleep 1; done" \
    >>"$dir/stdout.log" 2>&1 &
  remember "backend-$i" $!
  wait_for "backend-$i" in_instance "backend-$i" curl -fsS -o /dev/null "http://127.0.0.1:$port/api/v1/health"
}

write_lb_conf() {
  local dir="$WORK/nginx" i upstream=""
  mkdir -p "$dir/tmp"
  # max_fails=0: a static upstream would otherwise remember failures and take a
  # replica out of rotation for fail_timeout, answering "no live upstreams"
  # 502s of its own. The production config resolves `backend` per request
  # through a variable, which builds a fresh implicit upstream each time and
  # keeps no such memory; max_fails=0 is the static equivalent.
  for i in $(seq 1 "$REPLICAS"); do upstream="$upstream    server 127.0.0.1:$(backend_port "$i") max_fails=0;"$'\n'; done
  {
    echo "worker_processes 2;"
    echo "pid $dir/nginx.pid;"
    echo "error_log $dir/error.log warn;"
    echo "events { worker_connections 4096; }"
    echo "http {"
    echo "  access_log off;"
    for t in client_body proxy fastcgi uwsgi scgi; do echo "  ${t}_temp_path $dir/tmp/$t;"; done
    # The variables that the production directives use.
    sed -n '/^map /,/^}/p' "$SRC/ops/nginx/backend-lb.conf"
    echo "  upstream backend_pool {"
    printf '%s' "$upstream"
    echo "  }"
    echo "  server {"
    echo "    listen 127.0.0.1:$LB_PORT;"
    echo "    location / {"
    # The production directives verbatim, minus the Docker-DNS indirection.
    sed -n '/location \/ {/,/^    }/p' "$SRC/ops/nginx/backend-lb.conf" |
      grep -E '^\s*proxy_' | grep -v 'proxy_pass'
    echo "      proxy_pass http://backend_pool;"
    echo "    }"
    echo "  }"
    echo "}"
  } >"$dir/nginx.conf"
}

start_lb() {
  start_instance "$NGINX_SIF" lb
  # A rejected configuration would otherwise show only as a service that never answers.
  in_instance lb nginx -t -q -p "$WORK/nginx" -c "$WORK/nginx/nginx.conf"
  in_instance lb nginx -p "$WORK/nginx" -c "$WORK/nginx/nginx.conf" -g 'daemon off;' >>"$WORK/nginx/stdout.log" 2>&1 &
  remember lb $!
  wait_for lb in_instance lb wget -q -O /dev/null "http://127.0.0.1:$LB_PORT/api/v1/health"
}

stack_up() {
  stack_down >/dev/null 2>&1 || true
  REPLICAS="$1"
  mkdir -p "$WORK/mysql/data" "$WORK/mysql/tmp" "$WORK/mysql/files" "$WORK/redis" "$WORK/seed"
  # k6 reads its credentials from these two seed files (k6/lib.js).
  cp "$SRC/backend/scripts/fixtures/demo/data.json" "$SRC/backend/scripts/seed-demo.ts" "$WORK/seed/"
  log "stack up ($REPLICAS backend replica(s)) in $WORK, ports $PORT_BASE+"
  mysql_opts
  S exec -B "$WORK" "$MYSQL_SIF" mysqld "${MYSQL_OPTS[@]}" --initialize-insecure
  start_db
  in_instance db mysql --socket="$WORK/mysql/sock" -uroot -e \
    "ALTER USER root@localhost IDENTIFIED BY '$DB_PASSWORD'; CREATE USER root@'127.0.0.1' IDENTIFIED BY '$DB_PASSWORD';
     GRANT ALL ON *.* TO root@'127.0.0.1' WITH GRANT OPTION; CREATE DATABASE staff_scheduler;"
  start_redis
  tc bash -c "npx dbmate --migrations-dir db/migrations --no-dump-schema up && npx ts-node scripts/seed-demo.ts && npx ts-node benchmarks/load/seed-large.ts" >"$WORK/seed.log" 2>&1 ||
    { cat "$WORK/seed.log"; return 1; }
  # Mirrors the backend environment in compose.yml; see the rationale there.
  cat >"$WORK/backend.env" <<EOF
NODE_ENV=development
DB_HOST=127.0.0.1
DB_PORT=$DB_PORT
DB_NAME=staff_scheduler
DB_USER=root
DB_PASSWORD=$DB_PASSWORD
REDIS_URL=redis://127.0.0.1:$REDIS_PORT
JWT_SECRET=load-test-only-secret-not-for-production
JWT_EXPIRES_IN=${LOAD_JWT_EXPIRES_IN:-4h}
DB_POOL_LIMIT=${LOAD_DB_POOL_LIMIT:-30}
DB_QUEUE_LIMIT=${LOAD_DB_QUEUE_LIMIT:-100}
LOG_LEVEL=${LOAD_LOG_LEVEL:-info}
TRUST_PROXY_HOPS=2
RATE_LIMIT_MAX_REQUESTS=${LOAD_RATE_LIMIT_MAX:-1000000}
EOF
  local i
  for i in $(seq 1 "$REPLICAS"); do start_backend "$i"; done
  write_lb_conf
  start_lb
}

stack_down() {
  local name
  for name in lb $(seq -f 'backend-%g' 1 "${REPLICAS:-8}") redis db; do stop_instance "$name"; done
  if [ "${KEEP_WORK:-0}" != 1 ]; then rm -rf "$WORK"; fi
}

run_k6() {
  local script="$1" envs=() kv
  shift
  for kv in "$@" "BASE_URL=http://127.0.0.1:$LB_PORT/api/v1"; do envs+=(--env "$kv"); done
  S exec --cleanenv -B "$SRC/backend/benchmarks/load/k6:/scripts" -B "$WORK/seed:/seed" -B "$RESULTS_DIR:/results" \
    --pwd /scripts "${envs[@]}" "$K6_SIF" \
    k6 run --quiet --log-format=raw --console-output="/results/$RUN_NAME/records.jsonl" "$script"
}

run_checker() { tc env LOG_LEVEL=error npx ts-node "benchmarks/load/check/$1" "${@:2}"; }

component() {
  case "$1" in
    db | redis) echo "$1" ;;
    # The last replica, as in the compose driver.
    replica) echo "backend-$REPLICAS" ;;
  esac
}

restart_component() {
  case "$1" in
    db) start_db ;;
    redis) start_redis ;;
    backend-*) start_backend "${1#backend-}" ;;
  esac
}

inject() {
  local name
  name="$(component "$1")"
  case "$CHAOS_MODE:$2" in
    stop:down) stop_instance "$name" ;;
    kill:down) stop_instance "$name" KILL ;;
    pause:down) daemon_pids "$name" | xargs -r kill -STOP || true ;;
    pause:up) daemon_pids "$name" | xargs -r kill -CONT || true ;;
    *:up) restart_component "$name" || true ;;
  esac
}

record_components() {
  local i exits
  for i in $(seq 1 "$REPLICAS"); do
    exits=0
    [ -f "$WORK/backend-$i/exits.csv" ] && exits="$(wc -l <"$WORK/backend-$i/exits.csv" | tr -d ' ')"
    echo "$1,backend-$i,$exits,$(daemon_pids "backend-$i" | grep -q . && echo running || echo stopped),,," >>"$RUN_DIR/containers.csv"
  done
}

# One process listing, each process counted for the component it descends from.
# The solver is a child of a backend but its own component: it is the one part
# that uses several cores. k6 is reported to show when it is the limit itself.
sample_components() {
  local f
  {
    for f in "$WORK"/pids/*; do echo "root $(basename "$f") $(cat "$f")"; done
    ps -e -o pid=,ppid=,cputimes=,rss=,comm=
  } | awk -v t="$(now_ms)" '
    $1 == "root" { name[$3] = $2; next }
    { parent[$1] = $2; cpu[$1] = $3; rss[$1] = $4; comm[$1] = $5 }
    END {
      for (p in parent) {
        q = p
        while (!(q in name) && (q in parent)) q = parent[q]
        if (comm[p] == "k6") c = "k6"
        else if (!(q in name)) continue
        else c = comm[p] ~ /^python/ ? "solver" : name[q]
        total[c] += cpu[p]
        memory[c] += rss[p]
      }
      for (c in total) printf "%s,%s,%s,%.1f\n", t, c, total[c], memory[c] / 1024
    }'
}

db_query() { in_instance db mysql --socket="$WORK/mysql/sock" -uroot -p"$DB_PASSWORD" staff_scheduler --batch -e "$1" 2>/dev/null; }

collect_logs() {
  local i
  for i in $(seq 1 "$REPLICAS"); do
    sed "s/^/backend-$i | /" "$WORK/backend-$i/stdout.log" 2>/dev/null
    [ -f "$WORK/backend-$i/exits.csv" ] && sed "s/^/backend-$i | process /" "$WORK/backend-$i/exits.csv"
  done >"$RUN_DIR/backend.log"
  cp "$WORK/mysql/error.log" "$RUN_DIR/mysqld-error.log" 2>/dev/null || true
  cp "$WORK/nginx/error.log" "$RUN_DIR/lb-error.log" 2>/dev/null || true
}
