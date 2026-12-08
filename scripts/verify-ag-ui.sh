#!/usr/bin/env bash
# Requires Docker, pnpm and a built Intelligence checkout (tested at f105731aa).
# Run from the SDK after pnpm build: scripts/verify-ag-ui.sh /path/to/Intelligence
set -euo pipefail
backend=$(cd "${1:?Pass the built Intelligence checkout}" && pwd)
sdk=$(cd "$(dirname "$0")/.." && pwd)
test -f "$backend/dist/apps/app-api/main.mjs"
test -f "$backend/libs/learning-processing/packages/learning-engine/dist/server.mjs"
containers=()
cleanup() {
  if (( ${#containers[@]} )); then docker rm -fv "${containers[@]}" > /dev/null; fi
}
trap cleanup EXIT
start() {
  id=$(docker run --rm -d --network bridge "$@")
  containers+=("$id")
}
port() { docker port "$1" "$2" | cut -d: -f2; }
start -p 127.0.0.1::5432 -e POSTGRES_USER=intelligence -e POSTGRES_DB=agui_e2e -e POSTGRES_PASSWORD=syntheticlocal pgvector/pgvector:0.8.2-pg16
pg=$id
start -p 127.0.0.1::6379 redis:7-alpine
redis=$id
start -p 127.0.0.1::9000 pgsty/minio:RELEASE.2026-08-04T00-00-00Z server /data
object=$id
for _ in {1..60}; do
  if docker exec "$pg" pg_isready -U intelligence -d agui_e2e > /dev/null &&
    docker exec "$object" mc alias set local http://127.0.0.1:9000 minioadmin minioadmin > /dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$object" mc mb local/agui-sdk-test
export APP_TEST_DATABASE_URL="postgresql://intelligence:syntheticlocal@127.0.0.1:$(port "$pg" 5432)/agui_e2e"
export APP_TEST_REDIS_URL="redis://127.0.0.1:$(port "$redis" 6379)"
export APP_TEST_S3_ENDPOINT="http://127.0.0.1:$(port "$object" 9000)"
export APP_TEST_S3_BUCKET=agui-sdk-test APP_TEST_S3_ACCESS_KEY=minioadmin APP_TEST_S3_SECRET_KEY=minioadmin
export APP_LEARNING_EVIDENCE_PREFIX=agui-sdk-test
(cd "$backend" && DATABASE_URL="$APP_TEST_DATABASE_URL" SKIP_SCHEMA_DUMP=1 pnpm app:migrate:migrate)
(cd "$backend" && DATABASE_URL="$APP_TEST_DATABASE_URL" SKIP_SCHEMA_DUMP=1 pnpm app:migrate:current)
(cd "$backend" && pnpm exec tsx --tsconfig tsconfig.base.json "$sdk/scripts/verify-ag-ui.mjs" "$backend")
