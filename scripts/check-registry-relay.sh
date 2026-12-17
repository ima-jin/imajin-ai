#!/usr/bin/env bash
# Usage: bash scripts/check-registry-relay.sh [https://registry.imajin.ai] [https://dev-registry.imajin.ai]
# Unauthenticated probes only; never follow redirects or send a valid operation.
set -euo pipefail

if (( $# == 0 )); then
  set -- https://registry.imajin.ai https://dev-registry.imajin.ai
fi
for base in "$@"; do
  case "$base" in
    https://registry.imajin.ai|https://registry.imajin.ai/|https://dev-registry.imajin.ai|https://dev-registry.imajin.ai/) ;;
    *) printf 'FAIL: expected a registry HTTPS origin\n' >&2; exit 1 ;;
  esac
done

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }

request() {
  local method=$1 url=$2
  local -a data=()
  if [[ "$method" == POST ]]; then
    data=(--header 'Content-Type: application/json' --data '{}')
  fi
  # -q ignores .curlrc (which could enable redirects/auth); no -L, retry or --fail.
  response=$(curl -q --silent --show-error --connect-timeout 10 --max-time 30 \
    --request "$method" "${data[@]}" --output "$work/body" \
    --write-out $'%{http_code}\n%{redirect_url}' "$url") || fail "$method $url transport error"
  status=${response%%$'\n'*}
  location=${response#*$'\n'}
  printf '%s %s -> %s\n' "$method" "$url" "$status"
}

answers_directly() {
  # A missing route (404/405) is allowed at the relay root/legacy operations
  # path; transport failures, redirects and server failures are not answers.
  [[ "$status" =~ ^[24][0-9][0-9]$ ]] || fail "expected non-3xx relay response, got $status"
}

for base in "$@"; do
  base=${base%/}
  case "$base" in
    https://dev-registry.imajin.ai) legacy=https://dev-jin.imajin.ai ;;
    *) legacy=https://jin.imajin.ai ;;
  esac
  for path in /relay /relay/ /relay/operations; do
    request GET "$base$path"
    answers_directly
  done
  request POST "$base/relay/operations"
  [[ "$status" == 401 ]] || fail "expected unauthenticated kernel write rejection (401), got $status"

  request GET "$base/relay/.well-known/dfos-relay"
  [[ "$status" == 200 ]] || fail "well-known must return 200"
  cp "$work/body" "$work/well-known"
  request GET "$base/relay/openapi.json"
  [[ "$status" == 200 ]] || fail "OpenAPI must return 200"
  node - "$base" "$work/well-known" "$work/body" <<'NODE'
const fs = require('node:fs');
const [base, wellKnownFile, openapiFile] = process.argv.slice(2);
try {
  const documents = [wellKnownFile, openapiFile].map(file => JSON.parse(fs.readFileSync(file, 'utf8')));
  const host = new URL(base).host;
  const [wellKnown, openapi] = documents;
  if (typeof wellKnown?.openapi !== 'string' || new URL(wellKnown.openapi, base).origin !== base) {
    throw new Error('noncanonical OpenAPI advertisement');
  }
  if (!Array.isArray(openapi?.servers) || openapi.servers.length === 0 ||
      openapi.servers.some(server => server?.url !== base)) {
    throw new Error('registry authority missing from OpenAPI servers');
  }
  function inspect(value) {
    if (typeof value === 'string') {
      if (/(?:dev-)?jin\.imajin\.ai/i.test(value)) throw new Error('jin self-URL advertised');
    } else if (Array.isArray(value)) {
      value.forEach(inspect);
    } else if (value && typeof value === 'object') {
      Object.values(value).forEach(inspect);
    }
  }
  documents.forEach(inspect);
  console.log(`PASS: ${host} advertisements name registry, not jin (upstream relay.dfos.com peer allowed)`);
} catch {
  console.error('FAIL: invalid JSON or noncanonical relay advertisements');
  process.exitCode = 1;
}
NODE

  request GET "$base/other"
  [[ "$status" == 301 && "$location" == "$legacy/registry/other" ]] || fail "non-relay redirect changed"
  printf 'PASS: Location %s\n' "$location"
  request GET "$legacy/registry/relay"
  answers_directly
  printf 'PASS: %s direct relay and legacy mount\n' "$base"
done
