#!/bin/sh
# The host-owned helper mints a fresh usage:emit app-service token per sweep.
# Its stdout is captured, never logged or passed as a command-line argument.
set -eu
: "${KERNEL_URL:?KERNEL_URL is required}"
: "${USAGE_EMITTER_CLI:?USAGE_EMITTER_CLI must point to the built CLI}"
USAGE_EMIT_TOKEN=$("$HOME/.local/libexec/imajin-usage-token")
if [ -z "$USAGE_EMIT_TOKEN" ]; then
  printf '%s\n' 'Usage token helper returned no token' >&2
  exit 1
fi
export USAGE_EMIT_TOKEN
exec node "$USAGE_EMITTER_CLI"
