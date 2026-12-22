#!/usr/bin/env bash
# Usage: bash /path/to/imajin-ai/scripts/deploy-standalone-dev.sh REPO dev-NAME
# Deploy the reviewed checkout; no fetch/reset, schema push or production path.
# Install/build in an isolated sibling. A failed install/build cannot modify the
# live node_modules/.next or call pm2. Keep logs private (build tools may log env).
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/deploy-safety.sh"
DEPLOY_STAGE=""
trap '[[ -z "$DEPLOY_STAGE" ]] || rm -rf -- "$DEPLOY_STAGE"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

main() {
  local repo="${1:-}" name="${2:-}"
  [[ $# -eq 2 && "$name" =~ ^dev-[a-z0-9-]+$ ]] || { deploy_error 'Expected REPO dev-NAME'; return 2; }
  local root sha previous="" install=true stage="" log
  root="$(cd "$repo" && pwd -P)"
  cd "$root"
  check_deploy_lockfiles npm
  sha="$(git rev-parse HEAD)"
  if [[ -f .next/.deploy-sha ]]; then previous="$(< .next/.deploy-sha)"; fi
  # Compare to the last SUCCESSFUL deployment, not HEAD^ or the pre-fetch SHA.
  # Missing/pruned history fails safe to a clean install, including first adoption.
  if [[ -d node_modules && -n "$previous" ]] &&
     git cat-file -e "${previous}^{commit}" 2>/dev/null &&
     git diff --quiet "$previous" "$sha" -- package.json package-lock.json; then
    install=false
  fi

  umask 077
  log="$(mktemp "${TMPDIR:-/tmp}/standalone-dev-deploy.XXXXXX.log")"
  stage="$(mktemp -d "$(dirname "$root")/.${root##*/}.deploy.XXXXXX")"
  DEPLOY_STAGE="$stage"
  tar --exclude=./.git --exclude=./.next --exclude=./node_modules \
    -cf - . | tar -xf - -C "$stage"
  if [[ "$install" == true ]]; then
    printf 'npm ci: dependency inputs changed or no successful deploy baseline\n'
    if ! (cd "$stage" && npm ci --ignore-scripts --include=dev) >> "$log" 2>&1; then
      deploy_error "$name npm ci failed; previous build/process untouched; private log: $log"
      return 1
    fi
  else
    printf 'Dependency inputs unchanged since %s; reusing a private copy\n' "$previous"
    cp -a node_modules "$stage/node_modules"
  fi
  if ! (cd "$stage" && npm run build) >> "$log" 2>&1 ||
     [[ ! -s "$stage/.next/BUILD_ID" ]]; then
    deploy_error "$name build failed or missing BUILD_ID; previous build/process untouched; private log: $log"
    return 1
  fi
  # Promotion happens only after the complete install/build succeeds.
  # Retain the previous pair for operator rollback; never build on mixed modules.
  local backup
  backup="$(mktemp -d "$(dirname "$root")/.${root##*/}.previous.XXXXXX")"
  [[ ! -e node_modules ]] || mv node_modules "$backup/node_modules"
  [[ ! -e .next ]] || mv .next "$backup/.next"
  mv "$stage/node_modules" node_modules
  mv "$stage/.next" .next
  if ! pm2 restart "$name" --update-env >> "$log" 2>&1; then
    deploy_error "$name restart failed; previous artifacts retained at $backup; private log: $log"
    return 1
  fi
  printf '%s\n' "$sha" > .next/.deploy-sha
  printf 'Deployed %s at %s; previous artifacts: %s\n' "$name" "$sha" "$backup"
}

main "$@"
