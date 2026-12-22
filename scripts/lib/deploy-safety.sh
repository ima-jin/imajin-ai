#!/usr/bin/env bash
# Shared deploy-only checks. Inspect the install root, never ancestor/sibling locks.
DEPLOY_SAFETY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$DEPLOY_SAFETY_DIR/alert-webhook.sh"

deploy_error() {
  local message="$*" webhook="${RESTART_ALERT_WEBHOOK:-${STATUS_ALERT_WEBHOOK:-}}"
  local file="${PM2_ALERT_WEBHOOK_FILE:-${HOME:-/tmp}/.config/imajin/pm2-alert-webhook.dev}"
  printf '::error title=Dev deploy failed::%s\n' "$message" >&2
  if [[ -z "$webhook" && -r "$file" ]]; then
    webhook="$(tr -d '[:space:]' < "$file")"
  fi
  send_alert_webhook dev-deploy "$webhook" "$message"
}

check_deploy_lockfiles() {
  local manager="$1" lock expected
  case "$manager" in
    npm) expected=package-lock.json ;;
    pnpm) expected=pnpm-lock.yaml ;;
    yarn) expected=yarn.lock ;;
    *) deploy_error "Unsupported deploy package manager"; return 1 ;;
  esac
  for lock in package-lock.json npm-shrinkwrap.json pnpm-lock.yaml yarn.lock; do
    if [[ "$lock" != "$expected" && ( -e "$lock" || -L "$lock" ) ]]; then
      deploy_error "Foreign lockfile $lock in $PWD (expected $expected); refusing install/build"
      return 1
    fi
  done
  if [[ ! -f "$expected" ]]; then
    deploy_error "Missing $expected in $PWD; refusing unlocked install/build"
    return 1
  fi
}
