#!/usr/bin/env bash
# Restore a webharness backup produced by scripts/backup.sh.
#
# Usage: scripts/restore.sh --dir DIR [--pg-container NAME] [--state-dir PATH]
#                           [--workspaces] [--yes]
#   --dir DIR         backup directory (required)
#   --pg-container    PostgreSQL container (default: compose postgres service)
#   --state-dir PATH  state directory to restore into (default: from .env)
#   --workspaces      also restore workspace homes (volumes / sandboxes);
#                     existing volumes/sandboxes are kept unless --yes
#   --yes             allow overwriting a non-empty target database/state
#
# Safety: refuses to overwrite a non-empty target database or state
# directory without --yes. Stop the API and gateway before restoring into a
# live installation (the runtime can stay up; it re-reads registrations).
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

backup_dir=""
pg_container=""
state_dir_arg=""
workspaces=0
yes=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) shift; backup_dir="${1:-}" ;;
    --pg-container) shift; pg_container="${1:-}" ;;
    --state-dir) shift; state_dir_arg="${1:-}" ;;
    --workspaces) workspaces=1 ;;
    --yes) yes=1 ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

log() { printf '\n==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

[ -n "$backup_dir" ] || die "--dir is required"
[ -f "$backup_dir/postgres.dump" ] || die "no postgres.dump in $backup_dir"
[ -f "$backup_dir/state.tar.gz" ] || die "no state.tar.gz in $backup_dir"
command -v docker >/dev/null || die "docker is required"

if [ -f "$backup_dir/SHA256SUMS" ]; then
  log "Verifying checksums"
  (cd "$backup_dir" && sha256sum -c SHA256SUMS --quiet) || die "checksum verification failed"
else
  echo "warning: no SHA256SUMS in backup; skipping integrity check" >&2
fi

if [ -z "$pg_container" ]; then
  [ -f .env ] || die ".env not found; pass --pg-container explicitly"
  pg_container="$(docker compose ps -q postgres 2>/dev/null | head -1)"
fi
[ -n "$pg_container" ] || die "PostgreSQL container not found (pass --pg-container)"
docker inspect "$pg_container" >/dev/null 2>&1 || die "container not found: $pg_container"

state_dir="$state_dir_arg"
if [ -z "$state_dir" ] && [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
  state_dir="${WH_STATE_DIR:-./.workspace-harness/accounts}"
fi
[ -n "$state_dir" ] || die "state directory unknown; pass --state-dir"
case "$state_dir" in
  /*) ;;
  *) state_dir="$repo_root/${state_dir#./}" ;;
esac

account_count="$(docker exec "$pg_container" psql -U workspace_harness -d workspace_harness -At \
  -c "SELECT count(*) FROM accounts" 2>/dev/null || echo 0)"
if [ "$account_count" != "0" ] && [ "$yes" -eq 0 ]; then
  die "target database already has $account_count accounts; pass --yes to overwrite"
fi
if [ -d "$state_dir" ] && [ -n "$(ls -A "$state_dir" 2>/dev/null)" ] && [ "$yes" -eq 0 ]; then
  die "state directory $state_dir is not empty; pass --yes to overwrite"
fi

log "Restoring PostgreSQL into $pg_container"
docker exec -i "$pg_container" pg_restore -U workspace_harness -d workspace_harness \
  --clean --if-exists --no-owner <"$backup_dir/postgres.dump"

log "Restoring state directory $state_dir"
mkdir -p "$(dirname "$state_dir")"
tar -xzf "$backup_dir/state.tar.gz" -C "$(dirname "$state_dir")"

if [ "$workspaces" -eq 1 ]; then
  [ -f "$backup_dir/workspaces.tsv" ] || die "--workspaces needs workspaces.tsv in the backup (re-run backup with --workspaces)"
  while IFS="$(printf '\t')" read -r ws_id ws_name ws_harness ws_isolation; do
    [ -n "$ws_id" ] || continue
    case "$ws_isolation" in
      container)
        archive="$backup_dir/workspaces/container-$ws_id.tar.gz"
        [ -f "$archive" ] || { echo "warning: $archive missing, skipped" >&2; continue; }
        volume="wh-$ws_id-data"
        if docker volume inspect "$volume" >/dev/null 2>&1; then
          if [ "$yes" -eq 0 ]; then
            echo "keeping existing volume $volume (pass --yes to overwrite)"
            continue
          fi
        else
          docker volume create "$volume" >/dev/null
        fi
        log "Restoring container workspace $ws_name volume $volume"
        docker run --rm --user 0:0 --entrypoint tar \
          -v "$volume:/data" -v "$backup_dir/workspaces:/in:ro" \
          workspace-harness:local -xzf "/in/container-$ws_id.tar.gz" -C /data \
          || die "restore of container workspace $ws_id failed"
        ;;
      sandbox)
        archive="$backup_dir/workspaces/sandbox-$ws_id.tar.gz"
        [ -f "$archive" ] || { echo "warning: $archive missing, skipped" >&2; continue; }
        command -v sbx >/dev/null || die "--workspaces with sandbox workspaces needs sbx on PATH"
        if sbx ls 2>/dev/null | grep -q "wh-$ws_id"; then
          if [ "$yes" -eq 0 ]; then
            echo "keeping existing sandbox wh-$ws_id (pass --yes to overwrite)"
            continue
          fi
          sbx rm --force "wh-$ws_id" >/dev/null 2>&1 || true
        fi
        log "Restoring sandbox workspace $ws_name"
        sbx create --name "wh-$ws_id" --template workspace-harness-sbx:local --pull never \
          --env "WH_WORKSPACE_ID=$ws_id" --env "WH_HARNESS=$ws_harness" \
          --no-progress shell >/dev/null \
          || die "creating sandbox wh-$ws_id failed (template missing?)"
        sbx run -d --name "wh-$ws_id" >/dev/null 2>&1 || true
        sbx cp "$archive" "wh-$ws_id:/tmp/home.tar.gz" >/dev/null \
          || die "copying archive into sandbox wh-$ws_id failed"
        sbx exec -u root "wh-$ws_id" -- sh -c \
          'tar -xzf /tmp/home.tar.gz -C /home/node && rm -f /tmp/home.tar.gz && chown -R 1000:1000 /home/node' \
          >/dev/null || die "extracting home in sandbox wh-$ws_id failed"
        sbx stop "wh-$ws_id" >/dev/null 2>&1 || true
        ;;
      *) echo "warning: unknown isolation '$ws_isolation' for $ws_id, skipped" >&2 ;;
    esac
  done <"$backup_dir/workspaces.tsv"
fi

log "Restore complete"
echo "Start the services (gateway, runtime, api) and verify with:"
echo "  curl -fsS http://127.0.0.1:\${WH_API_PORT:-4310}/readyz"
