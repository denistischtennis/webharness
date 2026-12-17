#!/usr/bin/env bash
# Backup all three webharness state domains:
#   1. PostgreSQL (accounts, workspaces, encrypted credentials, usage, ...)
#   2. WH_STATE_DIR (global asset archives, legacy sqlite)
#   3. Workspace homes (opt-in with --workspaces: container volumes tarred,
#      sandbox /home/node copied via sbx cp; slow for large homes)
#
# Usage: scripts/backup.sh [--output DIR] [--workspaces]
#   --output DIR    destination (default: backups/webharness-<timestamp>)
#   --workspaces    also export every workspace's home directory
#
# The output directory contains postgres.dump, state.tar.gz, manifest.txt,
# SHA256SUMS, and (with --workspaces) workspaces.tsv + workspaces/*.tar.gz.
# Keep WH_CREDENTIAL_KEY (in .env) with the backup: sealed provider/VPN
# secrets cannot be recovered without it.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

out=""
workspaces=0
while [ $# -gt 0 ]; do
  case "$1" in
    --output) shift; out="${1:-}"; [ -n "$out" ] || { echo "--output needs a directory" >&2; exit 2; } ;;
    --workspaces) workspaces=1 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done
[ -n "$out" ] || out="backups/webharness-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$out"
out="$(cd "$out" && pwd)"

log() { printf '\n==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

command -v docker >/dev/null || die "docker is required"
[ -f .env ] || die ".env not found; run scripts/setup.sh first"
set -a
# shellcheck disable=SC1091
. ./.env
set +a

pg_container="$(docker compose ps -q postgres 2>/dev/null | head -1)"
[ -n "$pg_container" ] || die "PostgreSQL container not found (docker compose ps postgres)"
state_dir="${WH_STATE_DIR:-./.workspace-harness/accounts}"
case "$state_dir" in
  /*) ;;
  *) state_dir="$repo_root/${state_dir#./}" ;;
esac
[ -d "$state_dir" ] || die "state directory not found: $state_dir"

manifest="$out/manifest.txt"
{
  echo "webharness backup"
  echo "created: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "git: $(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
  echo "host: $(hostname)"
  echo "postgres_container: $pg_container"
  echo "state_dir: $state_dir"
} >"$manifest"

log "Dumping PostgreSQL"
docker exec "$pg_container" pg_dump -U workspace_harness -d workspace_harness -Fc >"$out/postgres.dump"
[ -s "$out/postgres.dump" ] || die "pg_dump produced an empty file"

log "Archiving state directory"
tar -czf "$out/state.tar.gz" -C "$(dirname "$state_dir")" "$(basename "$state_dir")"

log "Recording workspace inventory"
docker exec "$pg_container" psql -U workspace_harness -d workspace_harness -At -F "$(printf '\t')" \
  -c "SELECT id, name, harness, isolation FROM workspaces ORDER BY id" \
  >"$out/workspaces.tsv" || true

if [ "$workspaces" -eq 1 ]; then
  mkdir -p "$out/workspaces"
  while IFS="$(printf '\t')" read -r ws_id ws_name ws_harness ws_isolation; do
    [ -n "$ws_id" ] || continue
    log "Exporting $ws_isolation workspace $ws_name ($ws_id)"
    case "$ws_isolation" in
      container)
        docker volume inspect "wh-$ws_id-data" >/dev/null 2>&1 \
          || { echo "warning: volume wh-$ws_id-data missing, skipped" >&2; continue; }
        docker run --rm --user 0:0 --entrypoint tar \
          -v "wh-$ws_id-data:/data:ro" -v "$out/workspaces:/out" \
          workspace-harness:local -czf "/out/container-$ws_id.tar.gz" -C /data . \
          || die "export of container workspace $ws_id failed"
        ;;
      sandbox)
        stage="$(mktemp -d)"
        command -v sbx >/dev/null || die "--workspaces with sandbox workspaces needs sbx on PATH"
        sbx cp "wh-$ws_id:/home/node" "$stage" >/dev/null 2>&1 \
          || { echo "warning: sbx cp failed for $ws_id, skipped" >&2; rm -rf "$stage"; continue; }
        tar -czf "$out/workspaces/sandbox-$ws_id.tar.gz" -C "$stage/node" . \
          || die "packing sandbox workspace $ws_id failed"
        rm -rf "$stage"
        ;;
      *) echo "warning: unknown isolation '$ws_isolation' for $ws_id, skipped" >&2 ;;
    esac
  done <"$out/workspaces.tsv"
fi

log "Checksumming artifacts"
(
  cd "$out"
  sha256sum postgres.dump state.tar.gz >>SHA256SUMS
  [ -d workspaces ] && find workspaces -type f -exec sha256sum {} + >>SHA256SUMS || true
  sort -u SHA256SUMS -o SHA256SUMS
)

log "Backup complete: $out"
ls -la "$out"
echo "Restore with: scripts/restore.sh --dir $out"
