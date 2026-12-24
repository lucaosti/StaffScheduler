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

cleanup() {
  local status=$?
  [ "$status" -eq 0 ] || compose logs --tail 100 || true
  compose down --volumes --rmi local || true
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

step "configure"
secret="$(openssl rand -hex 32)"
sed -E "s/^(MYSQL_ROOT_PASSWORD|MYSQL_PASSWORD|REDIS_PASSWORD|JWT_SECRET|GRAFANA_ADMIN_PASSWORD)=.*/\1=$secret/" \
  .env.example > "$work/.env"

step "build, start and migrate"
compose up --detach --build --wait

step "passed"
