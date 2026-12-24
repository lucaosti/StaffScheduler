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
  docker rm --force staffscheduler-smoke-standalone >/dev/null 2>&1 || true
  compose --profile '*' down --volumes --remove-orphans --rmi local || true
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

step "configure"
secret="$(openssl rand -hex 32)"
mkdir "$work/backups"
sed -E \
  -e "s/^(MYSQL_ROOT_PASSWORD|MYSQL_PASSWORD|REDIS_PASSWORD|JWT_SECRET|GRAFANA_ADMIN_PASSWORD)=.*/\1=$secret/" \
  -e "s|^BACKUP_HOST_DIR=.*|BACKUP_HOST_DIR=$work/backups|" \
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
unit="$(request_id "$api/org/units" -d '{"name":"Smoke"}')"
request "$api/employees" -d '{"email":"nurse@yourhospital.com","password":"change_me_immediately",
  "firstName":"Smoke","lastName":"Nurse","departmentIds":['"$department"'],"orgUnitId":'"$unit"'}'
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

step "the calendar feed gives an employee's hours in the zone of the installation"
request "$api/schedules/$schedule/publish" -X PATCH -d '{}'
mv "$work/cookies" "$work/admin-cookies"
request "$api/auth/login" -d '{"email":"nurse@yourhospital.com","password":"change_me_immediately"}'
token="$(request "$api/calendar/tokens" -d '{"label":"Phone"}' | sed -E 's/.*"token":"([^"]*)".*/\1/')"
mv "$work/admin-cookies" "$work/cookies"
feed="$(curl -fsS "$api/calendar/feed.ics?token=$token")"
echo "$feed"
[[ $feed == *DTSTART:20300107T080000Z*DTEND:20300107T160000Z* ]]

step "API documentation"
curl -fsS http://localhost:3000/api/docs-assets/swagger-ui-bundle.js > "$work/swagger.js"
[[ $(curl -fsS http://localhost:3000/api/openapi.json) == *'"/auth/login"'* ]]

step "logs, metrics and a restore into a scratch database"
compose --profile ops up --detach --wait
[[ $(compose logs backend) == *'"level":"info"'* ]]
[[ $(curl -fsS --retry 30 --retry-delay 2 --retry-all-errors -u "admin:$secret" \
  http://localhost:3002/api/datasources/uid/prometheus/health) == *'"status":"OK"'* ]]
for _ in {1..30}; do
  logs="$(curl -fsS -u "admin:$secret" -G http://localhost:3002/api/datasources/proxy/uid/loki/loki/api/v1/query_range \
    --data-urlencode 'query={job="staff-scheduler-backend"}')" && [[ $logs == *'"values":[['* ]] && break
  sleep 2
done
[[ $logs == *'"values":[['* ]]
compose exec -T backup /scripts/backup.sh
dump="$(compose exec -T backup sh -c 'ls -1t /backups/*.sql.gz' | sed -n 1p)"
compose exec -T -e DB_NAME=restore_check -e DB_USER=root -e DB_PASSWORD="$secret" backup \
  /scripts/restore.sh "$dump"

step "the backend image on its own reports healthy"
# Compose replaces the image's health check, so only `docker run` exercises it.
docker run --detach --name staffscheduler-smoke-standalone --network staffscheduler-smoke_staff_scheduler_network \
  --env NODE_ENV=production --env DB_HOST=mysql --env DB_PASSWORD="$secret" --env JWT_SECRET="$secret" \
  staffscheduler-smoke-backend
health() { docker inspect --format '{{.State.Health.Status}}' staffscheduler-smoke-standalone; }
while [ "$(health)" = starting ]; do sleep 2; done
[ "$(health)" = healthy ]

step "back up, lose the database, restore"
backup_run() { compose run --rm --entrypoint "$1" backup "${@:2}"; }
backup_run /scripts/backup.sh
compose stop backend
# It closed its connections by itself instead of being killed.
[[ $(compose logs backend) == *"process exiting"* ]]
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
