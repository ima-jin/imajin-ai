#!/usr/bin/env bash
# Run from an app directory. The sibling keeps relative workspace/config paths
# intact; the live .next is never removed or written by a failed Next build.
staged_next_build() (
  set -euo pipefail
  local root="$PWD" stage
  stage="$(mktemp -d "../.deploy-${PWD##*/}.XXXXXX")" || exit 1
  stage="$(cd "$stage" && pwd -P)" || exit 1
  trap 'rm -rf -- "$stage"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  tar --exclude=./.next --exclude=./node_modules --exclude=./.git \
    -cf - . | tar -xf - -C "$stage" || exit 1
  if [[ -d node_modules ]]; then ln -s "$root/node_modules" "$stage/node_modules" || exit 1; fi
  cd "$stage" || exit 1
  pnpm run build || exit 1
  [[ -s .next/BUILD_ID ]] || { printf 'Build produced no BUILD_ID\n' >&2; exit 1; }
  cd "$root" || exit 1
  # Save the old output during promotion; failed builds never reach this point.
  if [[ -e .next ]]; then mv .next "$stage/previous-next" || exit 1; fi
  if ! mv "$stage/.next" .next; then
    [[ ! -e "$stage/previous-next" ]] || mv "$stage/previous-next" .next
    exit 1
  fi
)
