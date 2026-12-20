#!/usr/bin/env bash
# Real dependency-install proof, not a timing assertion in a unit test.
set -euo pipefail
image=${1:?usage: verify.sh IMAGE}
root=$(git rev-parse --show-toplevel)
fixture=$(mktemp -d)
logs=$(mktemp -d)
git -C "$root" archive HEAD | tar -x -C "$fixture"
# archive uses HEAD; include the current reviewed manifest when testing locally.
cp "$root/package.json" "$fixture/package.json"

run_install() {
  local name=$1 target=$2 network=$3 mode=$4
  tar -C "$fixture" -cf - . | docker run --rm -i --network="$network" \
    --env INSTALL_MODE="$mode" "$target" bash -euc '
      mkdir -p /tmp/work
      tar -xf - -C /tmp/work
      cd /tmp/work
      start=$(date +%s%3N)
      pnpm install --frozen-lockfile --ignore-scripts "$INSTALL_MODE" > /tmp/install.log 2>&1 || {
        tail -n 30 /tmp/install.log
        exit 1
      }
      printf "install_ms=%s\n" "$(( $(date +%s%3N) - start ))"
      grep -E "Progress:|Done in" /tmp/install.log
    ' > "$logs/warp-${name}.log"
  printf '%s: ' "$name"
  cat "$logs/warp-${name}.log"
}

# The toolchain stage is identical except that its pnpm store is empty.
run_install cold warp-dev:toolchain bridge --prefer-offline
run_install warm "$image" none --offline

# The default, non-root Warp user must also be able to use and extend the store.
docker run --rm --network=none "$image" bash -euc '
  test "$(id -u)" -ne 0
  test "$(sudo -n id -u)" = 0
  test -w "$npm_config_store_dir"
  test "$(pnpm store path)" = /opt/pnpm/store/v3
  test "$(pnpm config get package-import-method)" = copy
  node -e "const p = require(\"/opt/warp-lockfile/package.json\"); if (process.versions.node !== p.engines.node) process.exit(1)"
  test "pnpm@$(pnpm --version)" = "$(node -p "require(\"/opt/warp-lockfile/package.json\").packageManager")"
'
