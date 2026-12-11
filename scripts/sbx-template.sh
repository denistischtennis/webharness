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
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
pnpm_version="$(
  node -p 'require(process.argv[1]).packageManager.split("@").pop()' \
    "$script_dir/../package.json"
)"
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
ln -s ../lib/node_modules/bun/bin/bun.exe "$bundle_dir/usr/local/bin/bun"
# The Node distribution ships these as symlinks outside node_modules; a
# selective docker cp leaves the packages present but the CLIs unusable.
ln -s ../lib/node_modules/npm/bin/npm-cli.js "$bundle_dir/usr/local/bin/npm"
ln -s ../lib/node_modules/npm/bin/npx-cli.js "$bundle_dir/usr/local/bin/npx"
ln -s ../lib/node_modules/corepack/dist/corepack.js \
  "$bundle_dir/usr/local/bin/corepack"
# Pack only the copied trees. Extraction into / applies the archive's entries
# to /opt and /usr, so their mode and owner must be safe: mktemp and mkdir
# leave user-owned 0700 parents, which would make /usr inaccessible to the
# _apt user and break signature verification (apt reports "Cannot find gpgv").
# Packing "." would additionally apply the mktemp root's mode to / itself.
chmod -R a+rX "$bundle_dir"
tar --owner=0 --group=0 --numeric-owner \
  -C "$bundle_dir" -cf "$bundle_tar" opt usr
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
  ln -sf ../lib/node_modules/bun/bin/bun.exe /usr/local/bin/bun
  mkdir -p /home/node/workspace /home/node/.omp /home/node/.workspace-harness
  chown -R 1000:1000 /home/node
  chmod 700 /home/node/.workspace-harness
  apt-get update -qq
  # OMP downloads its own Puppeteer Chrome; the shell kit only lacks the
  # required shared libraries.
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
    openvpn python3-dev fonts-liberation \
    libnss3 libnspr4 libasound2t64 libatk1.0-0t64 libatk-bridge2.0-0t64 \
    libatspi2.0-0t64 libcairo2 libpango-1.0-0 libpangocairo-1.0-0 \
    libcups2t64 libgbm1 libx11-6 libxext6 libxtst6 libxkbcommon0 libegl1 \
    libglx0 libglvnd0 libopengl0 libgl1 libfontconfig1 libfreetype6 \
    libxrender1 libxi6 libsm6 libice6 libxfixes3 libxrandr2 libxcursor1 \
    libxcomposite1 libxdamage1
  rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*
'
sbx exec -u root "$sandbox" -- rm -f /tmp/webharness-bundle.tar

# The runner's task buttons spawn `corepack pnpm`. Egress is closed after the
# template is saved, so resolve the pinned pnpm release now and keep the cache
# on the workspace home disk for later offline runs.
sbx exec -u 1000 -e HOME=/home/node -w /opt/workspace-harness "$sandbox" \
  -- corepack prepare "pnpm@$pnpm_version" --activate

sbx policy rm network --force --sandbox "$sandbox" --resource '**' \
  >/dev/null 2>&1 || true
# Verify the CLIs and the cached pnpm release with egress closed, matching a
# normal workspace start.
sbx exec -u 1000 -e HOME=/home/node -w /opt/workspace-harness "$sandbox" \
  -- sh -c 'npm --version >/dev/null && npx --version >/dev/null \
    && corepack pnpm --version >/dev/null'

sbx stop "$sandbox" >/dev/null
echo "saving $template"
sbx template save "$sandbox" "$template"
echo "done: $template"
