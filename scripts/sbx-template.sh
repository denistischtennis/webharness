#!/usr/bin/env bash
# Build the local Docker Sandboxes template used by the accounts-mode runtime.
#
# The official shell kit is the base because it provides the privileged
# microVM runtime the workspace needs: full capabilities (including
# CAP_NET_ADMIN for TUN), a running Docker engine, and persistent storage.
# The webharness runner bundle is copied into that filesystem and the result
# is snapshotted with `sbx template save`.
#
# Usage: scripts/sbx-template.sh [TEMPLATE]
set -euo pipefail

template="${1:-workspace-harness-sbx:local}"
image="${WH_SBX_IMAGE:-workspace-harness:local}"
sandbox="wh-template-$$"
bundle_dir="$(mktemp -d)"
bundle_tar="$(mktemp --suffix=.tar)"
container=""

cleanup() {
  sbx rm --force "$sandbox" >/dev/null 2>&1 || true
  if [[ -n "$container" ]]; then
    docker rm "$container" >/dev/null 2>&1 || true
  fi
  rm -rf "$bundle_dir" "$bundle_tar"
}
trap cleanup EXIT

command -v sbx >/dev/null || {
  echo "sbx is not installed" >&2
  exit 1
}
sbx template ls --json >/dev/null || {
  echo "run 'sbx login' first" >&2
  exit 1
}
docker image inspect "$image" >/dev/null 2>&1 || {
  echo "missing image $image; build it with 'docker build -t $image .'" >&2
  exit 1
}

container="$(docker create "$image")"
mkdir -p "$bundle_dir/opt" "$bundle_dir/usr/local/bin" "$bundle_dir/usr/local/lib"
docker cp "$container:/opt/workspace-harness" "$bundle_dir/opt/workspace-harness"
docker cp "$container:/usr/local/bin/node" "$bundle_dir/usr/local/bin/node"
docker cp "$container:/usr/local/bin/grok" "$bundle_dir/usr/local/bin/grok"
docker cp "$container:/usr/local/lib/node_modules" \
  "$bundle_dir/usr/local/lib/node_modules"
ln -s ../lib/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js \
  "$bundle_dir/usr/local/bin/omp"
ln -s ../lib/node_modules/@openai/codex/bin/codex.js \
  "$bundle_dir/usr/local/bin/codex"
ln -s ../lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe \
  "$bundle_dir/usr/local/bin/claude"
ln -s ../lib/node_modules/bun/bin/bun.exe "$bundle_dir/usr/local/bin/bun"
tar -C "$bundle_dir" -cf "$bundle_tar" .
rm -rf "$bundle_dir"

echo "creating $sandbox from the official shell kit"
sbx create --name "$sandbox" --memory 2g --no-progress shell
sbx run -d --name "$sandbox" >/dev/null
# The shell kit denies all outbound traffic; apt needs a temporary allowance.
sbx policy allow network --sandbox "$sandbox" --protocol tcp '**' >/dev/null

sbx cp "$bundle_tar" "$sandbox:/tmp/webharness-bundle.tar"
sbx exec -u root "$sandbox" -- sh -c '
  set -e
  tar -C / -xf /tmp/webharness-bundle.tar
  rm -f /tmp/webharness-bundle.tar
  chmod 755 /usr/local/bin/node
  chmod 755 /usr/local/bin/grok
  ln -sf ../lib/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js /usr/local/bin/omp
  ln -sf ../lib/node_modules/@openai/codex/bin/codex.js /usr/local/bin/codex
  ln -sf ../lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe /usr/local/bin/claude
  ln -sf ../lib/node_modules/bun/bin/bun.exe /usr/local/bin/bun
  mkdir -p /home/node/workspace /home/node/.omp /home/node/.workspace-harness
  chown -R 1000:1000 /home/node
  chmod 700 /home/node/.workspace-harness
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq openvpn
  rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*
'
sbx exec -u root "$sandbox" -- rm -f /tmp/webharness-bundle.tar

sbx policy rm network --force --sandbox "$sandbox" --resource '**' \
  >/dev/null 2>&1 || true

sbx stop "$sandbox" >/dev/null
echo "saving $template"
sbx template save "$sandbox" "$template"
echo "done: $template"
