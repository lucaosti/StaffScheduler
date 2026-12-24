#!/usr/bin/env bash
# Install the production stack from this checkout, the way README.md describes,
# and check that it works.
#
# Usage: ./scripts/smoke-deploy.sh
#
# Runs as its own Compose project with throwaway secrets and removes it at the
# end, so it never touches a deployment's data. The services' container names
# are fixed: stop a deployment running on the same host first.

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

work="$(mktemp -d)"

# -f: a developer's docker-compose.override.yml is not what is deployed.
compose() { docker compose -p staffscheduler-smoke --env-file "$work/.env" -f docker-compose.yml "$@"; }
step() { printf '\n==> %s\n' "$*"; }
# Prints the answer and fails unless it reports success. curl's own exit status is
# not enough: a redirect is not an error to it.
request() {
  local body
  body="$(curl -sS -b "$work/cookies" -c "$work/cookies" -H 'Content-Type: application/json' "$@")"
  [[ $body == *'"success":true'* ]] || { echo "$body" >&2; return 1; }
  echo "$body"
}
# Same, but prints only the first id in the answer.
request_id() { request "$@" | grep -o '"id":[0-9]*' | sed -n '1s/"id"://p'; }

cleanup() {
  local status=$?
  [ "$status" -eq 0 ] || compose logs --tail 100 || true
  compose down --volumes --remove-orphans --rmi local || true
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

step "configure"
secret="$(openssl rand -hex 32)"
sed -E "s/^(MYSQL_ROOT_PASSWORD|MYSQL_PASSWORD|REDIS_PASSWORD|JWT_SECRET|GRAFANA_ADMIN_PASSWORD)=.*/\1=$secret/" \
  .env.example > "$work/.env"
echo "TZ=Europe/Rome" >> "$work/.env"

step "build, start and migrate"
compose up --detach --build --wait

step "MySQL and the backend share the time zone"
# shellcheck disable=SC2016
mysql_offset="$(compose exec -T mysql sh -c \
  'mysql -N -uroot -p"$MYSQL_ROOT_PASSWORD" -e "SELECT TIMESTAMPDIFF(MINUTE, UTC_TIMESTAMP(), NOW())"')"
backend_offset="$(compose exec -T backend node -p '0 - new Date().getTimezoneOffset()')"
echo "minutes ahead of UTC: MySQL $mysql_offset, backend $backend_offset"
[ "$mysql_offset" = "$backend_offset" ] && [ "$backend_offset" -gt 0 ]

step "create the administrator"
sed -e '/"_instructions"/,/\],/d' -e 's/TODO_//g' \
  backend/scripts/fixtures/production/config.template.json > "$work/config.json"
SEED_CONFIG_DIR="$work" compose run --rm --build seed

step "sign in through the web server"
api=http://localhost:3000/api/v1
request "$api/auth/login" -d '{"email":"admin@yourhospital.com","password":"change_me_immediately"}'
request "$api/auth/verify"

step "generate a schedule"
department="$(request_id "$api/departments")"
request "$api/employees" -d '{"email":"nurse@yourhospital.com","password":"change_me_immediately",
  "firstName":"Smoke","lastName":"Nurse","departmentIds":['"$department"']}'
schedule="$(request_id "$api/schedules" -d '{"name":"Smoke","startDate":"2030-01-07","endDate":"2030-01-13",
  "departmentId":'"$department"'}')"
request "$api/shifts" -d '{"scheduleId":'"$schedule"',"departmentId":'"$department"',"date":"2030-01-07",
  "startTime":"09:00","endTime":"17:00","minStaff":1,"maxStaff":1}'
request "$api/schedules/$schedule/generate" -X POST
for _ in {1..60}; do
  job="$(request "$api/schedules/$schedule/optimization")"
  [[ $job == *'"state":"completed"'* ]] && break
  sleep 2
done
echo "$job"
for expected in '"assignmentsCreated":1' '"engine":"or-tools"' '"degraded":false'; do
  [[ $job == *"$expected"* ]] || { echo "the result does not contain $expected" >&2; exit 1; }
done

step "back up, lose the database, restore"
mkdir "$work/backups"
backup_run() { BACKUP_HOST_DIR="$work/backups" compose run --rm --entrypoint "$1" backup "${@:2}"; }
backup_run /scripts/backup.sh
compose stop backend
# The variables are the backup container's own: the application user, not root.
# shellcheck disable=SC2016
backup_run bash -c 'mysql -h"$DB_HOST" -u"$DB_USER" -p"$DB_PASSWORD" -e "DROP DATABASE $DB_NAME"'
backup_run /scripts/restore.sh --latest
compose up --detach --wait backend
# Retried: nginx may hold the backend's previous address for a few seconds.
request "$api/schedules/$schedule" --retry 10 --retry-delay 2

step "rolling deploy with a pending migration"
export COMPOSE_PROJECT_NAME=staffscheduler-smoke COMPOSE_ENV_FILES="$work/.env" \
  COMPOSE_FILE=docker-compose.yml:docker-compose.scale.yml
docker compose up --detach --wait --scale backend=2
docker compose run --rm migrate rollback
ops/deploy/rolling-deploy.sh 2
docker compose run --rm migrate status --exit-code

step "passed"
