#!/usr/bin/env bash
# Upgrade a webharness checkout: pull, rebuild everything, republish into the
# checkout root, and restart the systemd units (or print the manual commands).
# Run from the checkout that the services execute from.
#
# Usage: scripts/upgrade.sh [options]
#   --template      rebuild the Docker Sandboxes template after pulling
#   --skip-image    do not rebuild the workspace-harness:local Docker image
#   --no-restart    rebuild only; print restart instructions instead of restarting
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

template=0
skip_image=0
restart=1
for arg in "$@"; do
  case "$arg" in
    --template) template=1 ;;
    --skip-image) skip_image=1 ;;
    --no-restart) restart=0 ;;
    -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

log() { printf '\n==> %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

[ -d .git ] || die "run from a git checkout"
[ -z "$(git status --porcelain)" ] || die "working tree is dirty; commit or stash first"

export PATH="$HOME/.dotnet:$PATH"
command -v dotnet >/dev/null || die "dotnet not found (export PATH=\"\$HOME/.dotnet:\$PATH\" or re-run scripts/setup.sh)"

before="$(git rev-parse --short HEAD)"
log "Pulling (fast-forward only)"
git pull --ff-only
after="$(git rev-parse --short HEAD)"
[ "$before" != "$after" ] || warn "already at $after; rebuilding anyway"

log "Installing npm dependencies"
corepack pnpm install --frozen-lockfile
log "Building browser bundle"
corepack pnpm build
log "Building the C# backend (Release)"
dotnet build backend/WebHarness.slnx -c Release

runner_changed="$(git diff --name-only "$before" "$after" -- src/runner Dockerfile scripts/sbx-template.sh || true)"
if [ "$skip_image" -eq 0 ]; then
  log "Building workspace image workspace-harness:local"
  docker build -t workspace-harness:local .
fi
if [ -n "$runner_changed" ]; then
  if [ "$template" -eq 1 ]; then
    log "Runner/image inputs changed; rebuilding the sandbox template"
    scripts/sbx-template.sh workspace-harness-sbx:local
  else
    warn "runner inputs changed ($runner_changed); existing sandboxes keep the old template."
    warn "Rebuild it with: scripts/sbx-template.sh workspace-harness-sbx:local  (or re-run with --template)"
  fi
fi

pkg_version="$(node -p "require('./package.json').version")"
printf 'WH_BUILD_VERSION=%s+%s\n' "$pkg_version" "$after" > version.env

units_installed=0
if systemctl list-unit-files webharness-api.service --no-legend 2>/dev/null | grep -q webharness; then
  units_installed=1
fi
if [ -x api/WebHarness.Api ] || [ -f api/WebHarness.Api.dll ] || [ "$units_installed" -eq 1 ]; then
  log "Republishing host services"
  dotnet publish backend/src/WebHarness.Api -c Release -o "$repo_root/api"
  dotnet publish backend/src/WebHarness.ModelGateway -c Release -o "$repo_root/gateway"
  dotnet publish backend/src/WebHarness.Runtime -c Release -o "$repo_root/runtime"
  dotnet publish backend/src/WebHarness.Cli -c Release -o "$repo_root/cli"
fi

api_port="${WH_API_PORT:-4310}"
if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
  api_port="${WH_API_PORT:-4310}"
fi

if [ "$units_installed" -eq 1 ] && [ "$restart" -eq 1 ]; then
  log "Restarting services (gateway, runtime, api)"
  sudo systemctl restart webharness-gateway webharness-runtime webharness-api
  for _ in $(seq 1 30); do
    if curl -fsS "http://127.0.0.1:$api_port/readyz" >/dev/null 2>&1; then
      log "API ready at $after"
      exit 0
    fi
    sleep 1
  done
  die "API did not become ready at http://127.0.0.1:$api_port/readyz; check: journalctl -u webharness-api -n 50"
fi

log "Upgrade built ($before -> $after); restart manually"
printf '  With systemd units:\n'
printf '    sudo systemctl restart webharness-gateway webharness-runtime webharness-api\n'
printf '  Foreground: restart the three host processes in gateway, runtime, api order\n'
printf '    (set -a; . ./.env; set +a; corepack pnpm host:gateway / host:runtime / host:api)\n'
printf '  Then verify: curl -fsS http://127.0.0.1:%s/readyz\n' "$api_port"
