#!/usr/bin/env bash
# Generates openapi.json by booting the real API (Development, throwaway
# PostgreSQL, no runtime listener needed) and fetching its OpenAPI document.
# Used by `pnpm contracts:openapi` (which then derives TypeScript types via
# openapi-typescript) and by CI's drift check.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

command -v docker >/dev/null || { echo "error: docker is required" >&2; exit 1; }
[ -f backend/src/WebHarness.Api/bin/Release/net10.0/WebHarness.Api.dll ] \
  || { echo "error: Release build missing; run: dotnet build backend/WebHarness.slnx -c Release" >&2; exit 1; }

tmp="$(mktemp -d /tmp/wh-openapi.XXXXXX)"
pg_name="wh-openapi-pg-$$"
api_pid=""
cleanup() {
  [ -n "$api_pid" ] && kill "$api_pid" 2>/dev/null || true
  docker rm -f "$pg_name" >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT

pg_password="$(openssl rand -hex 16)"
docker run -d --name "$pg_name" \
  -e POSTGRES_DB=workspace_harness \
  -e POSTGRES_USER=workspace_harness \
  -e POSTGRES_PASSWORD="$pg_password" \
  -p 127.0.0.1:15434:5432 \
  postgres:17-bookworm >/dev/null
for _ in $(seq 1 30); do
  docker exec "$pg_name" pg_isready -U workspace_harness -d workspace_harness >/dev/null 2>&1 && break
  sleep 1
done

mkdir -p "$tmp/state"
chmod 700 "$tmp/state"
export DATABASE_URL="postgresql://workspace_harness:$pg_password@127.0.0.1:15434/workspace_harness"
export WH_STATE_DIR="$tmp/state"
export WH_RUNTIME_SOCKET="$tmp/runtime.sock"
export WH_API_HOST=127.0.0.1
export WH_API_PORT=14310
export WH_MODELS_FILE="$repo_root/models.gateway.json"
export WH_GATEWAY_SECRET="$(openssl rand -hex 32)"
export WH_CREDENTIAL_KEY="$(openssl rand -hex 32)"
export ASPNETCORE_ENVIRONMENT=Development

dotnet_cmd="$(command -v dotnet || echo "$HOME/.dotnet/dotnet")"
"$dotnet_cmd" backend/src/WebHarness.Api/bin/Release/net10.0/WebHarness.Api.dll \
  >"$tmp/api.log" 2>&1 &
api_pid=$!

for _ in $(seq 1 60); do
  curl -fsS http://127.0.0.1:14310/healthz >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS http://127.0.0.1:14310/healthz >/dev/null 2>&1 \
  || { tail -20 "$tmp/api.log" >&2; echo "error: API did not become ready" >&2; exit 1; }

curl -fsS http://127.0.0.1:14310/openapi/v1.json -o openapi.json
echo "wrote openapi.json ($(wc -c <openapi.json) bytes)"
