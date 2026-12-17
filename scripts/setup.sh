#!/usr/bin/env bash
# One-shot webharness setup: toolchain, builds, .env, PostgreSQL, and
# (optionally) systemd units. Idempotent: existing .env is never overwritten.
#
# Usage: scripts/setup.sh [options]
#   --skip-image     do not build the workspace-harness:local Docker image
#   --skip-postgres  do not start the PostgreSQL compose service
#   --no-units       do not publish binaries or install systemd units
#   --template       also build the Docker Sandboxes template (needs `sbx login`)
#   --start          start the services after installing units
#   --install-node   install Node.js 24 from NodeSource when missing/old (sudo)
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

skip_image=0
skip_postgres=0
units=1
template=0
start=0
install_node=0
for arg in "$@"; do
  case "$arg" in
    --skip-image) skip_image=1 ;;
    --skip-postgres) skip_postgres=1 ;;
    --no-units) units=0 ;;
    --template) template=1 ;;
    --start) start=1 ;;
    --install-node) install_node=1 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

log() { printf '\n==> %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

command -v docker >/dev/null || die "docker is required but not installed"
docker compose version >/dev/null 2>&1 || die "docker compose v2 is required"

# --- Node.js 24 -------------------------------------------------------------
node_ok=0
if command -v node >/dev/null; then
  major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [ "$major" -ge 24 ] 2>/dev/null && node_ok=1
fi
if [ "$node_ok" -eq 0 ]; then
  if [ "$install_node" -eq 1 ]; then
    log "Installing Node.js 24 from NodeSource"
    curl -fsSL https://deb.nodesource.com/setup_24.x | sudo bash -
    sudo apt-get install -y nodejs
  else
    die "Node.js >= 24 is required (found: $(command -v node || echo none)). Re-run with --install-node or install manually."
  fi
fi
log "Node $(node -v), corepack pnpm $(corepack pnpm -v)"

# --- .NET SDK 10 ------------------------------------------------------------
export PATH="$HOME/.dotnet:$PATH"
if ! dotnet --list-sdks 2>/dev/null | grep -q '^10\.'; then
  log "Installing .NET SDK 10.0.405 into ~/.dotnet"
  tmp_install="$(mktemp)"
  curl -fsSL https://dot.net/v1/dotnet-install.sh -o "$tmp_install"
  bash "$tmp_install" --version 10.0.405 --install-dir "$HOME/.dotnet"
  rm -f "$tmp_install"
fi
log "dotnet $(dotnet --version)"

# --- Builds -----------------------------------------------------------------
log "Installing npm dependencies"
corepack pnpm install --frozen-lockfile
log "Building browser bundle"
corepack pnpm build
log "Building the C# backend (Release)"
dotnet build backend/WebHarness.slnx -c Release
if [ "$skip_image" -eq 0 ]; then
  log "Building workspace image workspace-harness:local"
  docker build -t workspace-harness:local .
fi

# --- .env -------------------------------------------------------------------
if [ -f .env ]; then
  log "Keeping existing .env"
  if grep -q 'change-me' .env; then
    warn ".env still contains change-me secrets; replace them before starting services"
  fi
else
  log "Generating .env with fresh secrets"
  cp .env.example .env
  postgres_pw="$(openssl rand -hex 32)"
  gateway_secret="$(openssl rand -hex 32)"
  credential_key="$(openssl rand -hex 32)"
  lan_ip="$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9][0-9.]*\).*/\1/p')"
  [ -n "$lan_ip" ] || lan_ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  [ -n "$lan_ip" ] || lan_ip="127.0.0.1"
  sed -i \
    -e "s|^WH_POSTGRES_PASSWORD=.*|WH_POSTGRES_PASSWORD=$postgres_pw|" \
    -e "s|^WH_GATEWAY_SECRET=.*|WH_GATEWAY_SECRET=$gateway_secret|" \
    -e "s|^WH_CREDENTIAL_KEY=.*|WH_CREDENTIAL_KEY=$credential_key|" \
    -e "s|^WH_MODEL_GATEWAY_URL=.*|WH_MODEL_GATEWAY_URL=http://$lan_ip:4320|" \
    .env
  if command -v sbx >/dev/null; then
    sbx_bin="$(command -v sbx)"
    sed -i "s|^WH_SBX_BIN=.*|WH_SBX_BIN=$sbx_bin|" .env
  fi
  chmod 600 .env
  log "WH_MODEL_GATEWAY_URL set to http://$lan_ip:4320 (edit .env if wrong)"
fi

# Version stamp shared by the three host processes (see BuildInfo).
pkg_version="$(node -p "require('./package.json').version")"
git_sha="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
printf 'WH_BUILD_VERSION=%s+%s\n' "$pkg_version" "$git_sha" > version.env

set -a
# shellcheck disable=SC1091
. ./.env
set +a
state_dir="${WH_STATE_DIR:-./.workspace-harness/accounts}"
case "$state_dir" in
  /*) ;;
  *) state_dir="$repo_root/${state_dir#./}" ;;
esac
mkdir -p "$state_dir"
chmod 700 "$state_dir"

# --- PostgreSQL -------------------------------------------------------------
if [ "$skip_postgres" -eq 0 ]; then
  log "Starting PostgreSQL"
  docker compose up -d postgres
  for _ in $(seq 1 30); do
    if docker compose exec -T postgres pg_isready -U workspace_harness -d workspace_harness >/dev/null 2>&1; then
      break
    fi
    sleep 1
  done
  docker compose exec -T postgres pg_isready -U workspace_harness -d workspace_harness >/dev/null \
    || die "PostgreSQL did not become ready"
fi

# --- Sandbox template -------------------------------------------------------
if [ "$template" -eq 1 ]; then
  command -v sbx >/dev/null || die "--template needs sbx on PATH (run 'sbx login' first)"
  log "Building Docker Sandboxes template workspace-harness-sbx:local"
  scripts/sbx-template.sh workspace-harness-sbx:local
fi

# --- Publish + systemd units --------------------------------------------------
sudo=()
if [ "$units" -eq 1 ] && [ "$(id -u)" -ne 0 ]; then
  command -v sudo >/dev/null || die "systemd unit installation needs sudo (or re-run with --no-units)"
  sudo=(sudo)
fi
if [ "$units" -eq 1 ]; then
  log "Publishing host services into $repo_root/{api,gateway,runtime,cli}"
  dotnet publish backend/src/WebHarness.Api -c Release -o "$repo_root/api"
  dotnet publish backend/src/WebHarness.ModelGateway -c Release -o "$repo_root/gateway"
  dotnet publish backend/src/WebHarness.Runtime -c Release -o "$repo_root/runtime"
  dotnet publish backend/src/WebHarness.Cli -c Release -o "$repo_root/cli"
  log "Installing systemd units"
  "${sudo[@]}" cp deploy/systemd/webharness-gateway.service \
    deploy/systemd/webharness-runtime.service \
    deploy/systemd/webharness-api.service /etc/systemd/system/
  "${sudo[@]}" systemctl daemon-reload
  if [ "$start" -eq 1 ]; then
    "${sudo[@]}" systemctl enable --now webharness-gateway webharness-runtime webharness-api
  fi
fi

log "Setup complete"
printf '  API:       http://127.0.0.1:%s  (readyz: /readyz)\n' "${WH_API_PORT:-4310}"
if [ "$units" -eq 1 ] && [ "$start" -eq 0 ]; then
  printf '  Start:     sudo systemctl enable --now webharness-gateway webharness-runtime webharness-api\n'
elif [ "$units" -eq 0 ]; then
  printf '  Start:     set -a; . ./.env; set +a  (then, in three terminals: corepack pnpm host:gateway / host:runtime / host:api)\n'
fi
printf '  Admin:     set -a; . ./.env; set +a; %s corepack pnpm host:cli create-admin admin\n' "$([ -d ~/.dotnet ] && echo 'export PATH="$HOME/.dotnet:$PATH";')"
printf '  Logs:      journalctl -u webharness-api -f   (or the terminal you started each service in)\n'
command -v sbx >/dev/null || warn "sbx not found: sandbox workspaces need Docker Sandboxes (https://docs.docker.com/ai/sandboxes/)"
[ "$template" -eq 1 ] || warn "Sandbox template not rebuilt by default; run --template (needs 'sbx login' + deny-all policy) before creating sandbox workspaces"
