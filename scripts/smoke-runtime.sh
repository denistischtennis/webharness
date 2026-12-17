#!/usr/bin/env bash
# Real-runtime smoke test: boots the actual gateway + runtime + API against a
# throwaway PostgreSQL container, creates a workspace through the public API,
# waits for provisioning to finish, verifies the environment is running, then
# deletes it. This exercises the true sbx/docker lifecycle that the browser
# fixture (a TS reimplementation) cannot.
#
# Usage: scripts/smoke-runtime.sh [--sandbox] [--migrate]
#   --sandbox   also smoke a Docker Sandbox (sbx) workspace after the container one
#   --migrate   migrate the container workspace to sbx and back before deleting it
#
# Preconditions: Docker, built Release binaries (dotnet build -c Release),
# workspace-harness:local image (docker build -t workspace-harness:local .),
# and for --sandbox a logged-in sbx with the workspace-harness-sbx template.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

sandbox=0
migrate=0
for arg in "$@"; do
  case "$arg" in
    --sandbox) sandbox=1 ;;
    --migrate) migrate=1 ;;
    -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
log() { printf '\n==> %s\n' "$*"; }

command -v docker >/dev/null || die "docker is required"
docker image inspect workspace-harness:local >/dev/null 2>&1 \
  || die "workspace-harness:local image missing; build it with: docker build -t workspace-harness:local ."
for dll in \
  backend/src/WebHarness.Api/bin/Release/net10.0/WebHarness.Api.dll \
  backend/src/WebHarness.Runtime/bin/Release/net10.0/WebHarness.Runtime.dll \
  backend/src/WebHarness.ModelGateway/bin/Release/net10.0/WebHarness.ModelGateway.dll \
  backend/src/WebHarness.Cli/bin/Release/net10.0/WebHarness.Cli.dll; do
  [ -f "$dll" ] || die "missing $dll; build first: dotnet build backend/WebHarness.slnx -c Release"
done

tmp="$(mktemp -d /tmp/wh-smoke.XXXXXX)"
pg_name="wh-smoke-pg-$$"
pids=()
cleanup() {
  if [ "${WH_SMOKE_KEEP:-0}" = "1" ]; then
    echo "WH_SMOKE_KEEP=1: leaving logs in $tmp and container $pg_name running" >&2
    return
  fi
  for pid in "${pids[@]:-}"; do
    [ -n "$pid" ] && kill "$pid" 2>/dev/null || true
  done
  docker rm -f "$pg_name" >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT

api_port="${WH_SMOKE_API_PORT:-14310}"
gateway_port="${WH_SMOKE_GATEWAY_PORT:-14320}"
pg_port="${WH_SMOKE_PG_PORT:-15432}"
pg_password="$(openssl rand -hex 16)"
lan_ip="$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9][0-9.]*\).*/\1/p')"
[ -n "$lan_ip" ] || lan_ip="172.17.0.1"

export DATABASE_URL="postgresql://workspace_harness:$pg_password@127.0.0.1:$pg_port/workspace_harness"
export WH_STATE_DIR="$tmp/state"
export WH_RUNTIME_SOCKET="$tmp/runtime.sock"
export WH_API_HOST="127.0.0.1"
export WH_API_PORT="$api_port"
export WH_MODEL_GATEWAY_HOST="0.0.0.0"
export WH_MODEL_GATEWAY_PORT="$gateway_port"
export WH_MODEL_GATEWAY_URL="http://$lan_ip:$gateway_port"
export WH_GATEWAY_SECRET="$(openssl rand -hex 32)"
export WH_CREDENTIAL_KEY="$(openssl rand -hex 32)"
export WH_MODELS_FILE="$repo_root/models.gateway.json"
export WH_SBX_TEMPLATE="workspace-harness-sbx:local"
command -v sbx >/dev/null && export WH_SBX_BIN="$(command -v sbx)"
export WH_CONTAINER_IMAGE="workspace-harness:local"
export WH_BUILD_VERSION="0.1.0+smoke"
mkdir -p "$WH_STATE_DIR"
chmod 700 "$WH_STATE_DIR"

log "Starting throwaway PostgreSQL on port $pg_port"
docker run -d --name "$pg_name" \
  -e POSTGRES_DB=workspace_harness \
  -e POSTGRES_USER=workspace_harness \
  -e POSTGRES_PASSWORD="$pg_password" \
  -p "127.0.0.1:$pg_port:5432" \
  postgres:17-bookworm >/dev/null
for _ in $(seq 1 30); do
  docker exec "$pg_name" pg_isready -U workspace_harness -d workspace_harness >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$pg_name" pg_isready -U workspace_harness -d workspace_harness >/dev/null \
  || die "throwaway PostgreSQL did not become ready"

dotnet_cmd="$(command -v dotnet || echo "$HOME/.dotnet/dotnet")"
start_service() {
  local name="$1" dll="$2"
  "$dotnet_cmd" "$dll" >"$tmp/$name.log" 2>&1 &
  pids+=($!)
  log "Started $name (pid ${pids[-1]})"
}

log "Starting gateway, runtime, API (in order, like the systemd units)"
start_service gateway backend/src/WebHarness.ModelGateway/bin/Release/net10.0/WebHarness.ModelGateway.dll
for _ in $(seq 1 60); do
  curl -fsS "http://127.0.0.1:$gateway_port/healthz" >/dev/null 2>&1 && break
  sleep 1
done
start_service runtime backend/src/WebHarness.Runtime/bin/Release/net10.0/WebHarness.Runtime.dll
for _ in $(seq 1 30); do
  [ -S "$WH_RUNTIME_SOCKET" ] && break
  sleep 1
done
start_service api backend/src/WebHarness.Api/bin/Release/net10.0/WebHarness.Api.dll

api="http://127.0.0.1:$api_port"
for _ in $(seq 1 60); do
  curl -fsS "$api/readyz" >/dev/null 2>&1 && break
  sleep 1
done
if ! curl -fsS "$api/readyz" >/dev/null 2>&1; then
  echo "--- api log ---" >&2; tail -30 "$tmp/api.log" >&2 || true
  echo "--- runtime log ---" >&2; tail -30 "$tmp/runtime.log" >&2 || true
  die "API did not become ready"
fi
log "API ready: $(curl -s "$api/readyz")"

log "Creating the smoke administrator"
invite_output="$("$dotnet_cmd" backend/src/WebHarness.Cli/bin/Release/net10.0/WebHarness.Cli.dll create-admin smokeadmin)"
invite_code="$(printf '%s\n' "$invite_output" | tail -1)"
[ -n "$invite_code" ] || die "could not parse invitation code from CLI output"

cookies="$tmp/cookies.txt"
origin="Origin: http://127.0.0.1:$api_port"
redeem_status="$(curl -s -o /dev/null -w '%{http_code}' -c "$cookies" -H "$origin" \
  -H 'Content-Type: application/json' \
  -d "{\"code\":\"$invite_code\",\"password\":\"smoke-password-42\"}" \
  "$api/api/invitations/redeem")"
[ "$redeem_status" = "204" ] || die "redeem failed with HTTP $redeem_status"

smoke_workspace() {
  local isolation="$1"
  log "Creating $isolation workspace"
  local created
  created="$(curl -s -b "$cookies" -H "$origin" -H 'Content-Type: application/json' \
    -d "{\"name\":\"smoke-$isolation\",\"harness\":\"omp\",\"isolation\":\"$isolation\"}" \
    "$api/api/workspaces")"
  local ws_id
  ws_id="$(printf '%s' "$created" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')"
  [ -n "$ws_id" ] || die "workspace creation returned no id: $created"
  echo "workspace id: $ws_id"

  log "Waiting for provisioning"
  local state=""
  for _ in $(seq 1 90); do
    state="$(curl -s -b "$cookies" "$api/api/workspaces/$ws_id/provisioning" \
      | python3 -c 'import json,sys; print(json.load(sys.stdin).get("state",""))' 2>/dev/null || true)"
    [ "$state" = "ready" ] && break
    [ "$state" = "failed" ] && break
    sleep 2
  done
  if [ "$state" != "ready" ]; then
    echo "--- runtime log ---" >&2; tail -40 "$tmp/runtime.log" >&2 || true
    echo "--- api log ---" >&2; tail -40 "$tmp/api.log" >&2 || true
    die "$isolation workspace provisioning ended in state '$state'"
  fi

  log "Verifying the $isolation environment is running"
  if [ "$isolation" = "container" ]; then
    docker ps --filter "name=wh-$ws_id" --format '{{.Names}} {{.Status}}' | grep -q "Up" \
      || die "container wh-$ws_id is not running"
  else
    sbx ls 2>/dev/null | grep -q "wh-$ws_id" \
      || die "sandbox wh-$ws_id not listed by sbx"
  fi
  local harness_state
  harness_state="$(curl -s -b "$cookies" "$api/api/workspaces/$ws_id" \
    | python3 -c 'import json,sys; print(json.load(sys.stdin).get("status",""))' 2>/dev/null || true)"
  echo "runtime status: $harness_state"

  if [ "$migrate" -eq 1 ] && [ "$isolation" = "container" ]; then
    log "Planning migration (container -> sandbox)"
    local plan_json
    plan_json="$(curl -s -b "$cookies" "$api/api/workspaces/$ws_id/migrate/plan")"
    echo "plan: $plan_json"
    printf '%s' "$plan_json" \
      | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["currentIsolation"]=="container" and d["targetIsolation"]=="sandbox", d; print("plan:", d["environmentLabel"], d["environmentName"], "homeBytes:", d["homeBytes"])'
    log "Migrating container workspace to sandbox"
    local migrate_status migrate_body
    migrate_body="$(curl -s --max-time 600 -w '\n%{http_code}' -b "$cookies" -H "$origin" \
      -H 'Content-Type: application/json' -d '{"targetIsolation":"sandbox"}' \
      "$api/api/workspaces/$ws_id/migrate")"
    migrate_status="$(printf '%s' "$migrate_body" | tail -1)"
    printf '%s\n' "$migrate_body" | head -n -1
    [ "$migrate_status" = "204" ] || die "migration to sandbox failed with HTTP $migrate_status"
    sbx ls 2>/dev/null | grep -q "wh-$ws_id" || die "sandbox wh-$ws_id missing after migration"
    if docker ps -a --filter "name=wh-$ws_id" --format '{{.Names}}' | grep -q .; then
      die "container wh-$ws_id still exists after migrating to sandbox"
    fi
    log "Migrating sandbox workspace back to container"
    migrate_body="$(curl -s --max-time 600 -w '\n%{http_code}' -b "$cookies" -H "$origin" \
      -H 'Content-Type: application/json' -d '{"targetIsolation":"container"}' \
      "$api/api/workspaces/$ws_id/migrate")"
    migrate_status="$(printf '%s' "$migrate_body" | tail -1)"
    printf '%s\n' "$migrate_body" | head -n -1
    [ "$migrate_status" = "204" ] || die "migration back to container failed with HTTP $migrate_status"
    docker ps --filter "name=wh-$ws_id" --format '{{.Names}} {{.Status}}' | grep -q "Up" \
      || die "container wh-$ws_id not running after migrating back"
    if sbx ls 2>/dev/null | grep -q "wh-$ws_id"; then
      die "sandbox wh-$ws_id still exists after migrating back to container"
    fi
    log "Container -> sandbox -> container round-trip OK"
    log "Upgrading the container environment in place (same image)"
    migrate_body="$(curl -s --max-time 600 -w '\n%{http_code}' -b "$cookies" -H "$origin" \
      -H 'Content-Type: application/json' -d '{}' \
      "$api/api/workspaces/$ws_id/migrate")"
    migrate_status="$(printf '%s' "$migrate_body" | tail -1)"
    printf '%s\n' "$migrate_body" | head -n -1
    [ "$migrate_status" = "204" ] || die "in-place upgrade failed with HTTP $migrate_status"
    docker ps --filter "name=wh-$ws_id" --format '{{.Names}} {{.Status}}' | grep -q "Up" \
      || die "container wh-$ws_id not running after in-place upgrade"
    log "In-place upgrade OK"
  fi

  log "Deleting the $isolation workspace"
  local delete_status
  delete_status="$(curl -s -o /dev/null -w '%{http_code}' -b "$cookies" -H "$origin" \
    -H 'Content-Type: application/json' -d '{}' \
    "$api/api/workspaces/$ws_id/delete")"
  case "$delete_status" in
    200|204) ;;
    *) die "delete failed with HTTP $delete_status" ;;
  esac
  sleep 2
  if [ "$isolation" = "container" ]; then
    if docker ps -a --filter "name=wh-$ws_id" --format '{{.Names}}' | grep -q .; then
      die "container wh-$ws_id still exists after delete"
    fi
  fi
  log "$isolation workspace lifecycle OK"
}

smoke_workspace container
if [ "$sandbox" -eq 1 ]; then
  smoke_workspace sandbox
fi

log "SMOKE PASS"
