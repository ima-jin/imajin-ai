#!/usr/bin/env bash
# Operator-only, once per PM2 daemon, not once per environment. See deploy/README.md.
set -euo pipefail
umask 077

case "${1:---dry-run}" in
  --dry-run|--apply) MODE="${1:---dry-run}" ;;
  *) printf 'Usage: bash scripts/setup-pm2-logrotate.sh [--dry-run|--apply]\n' >&2; exit 2 ;;
esac
if (( $# > 1 )); then
  printf 'Pass exactly one mode.\n' >&2
  exit 2
fi

export PM2_HOME="${PM2_HOME:-${HOME:?HOME is required}/.pm2}"
ARCHIVE="$PM2_HOME/incident-3764"
MODULE="pm2-logrotate@3.0.1"
# TZ controls archive filenames; the cron uses the host's local timezone.
SETTINGS=(
  max_size 50M
  retain 14
  compress true
  dateFormat YYYY-MM-DD_HH-mm-ss-SSS
  workerInterval 30
  rotateInterval '0 0 * * *'
  rotateModule true
  TZ UTC
)

printf 'PM2_HOME=%s\nPreserve prod/dev logs in %s before installation.\n' "$PM2_HOME" "$ARCHIVE"
printf 'pm2 install %s\n' "$MODULE"
for (( i=0; i<${#SETTINGS[@]}; i+=2 )); do
  printf 'pm2 set pm2-logrotate:%s %q\n' "${SETTINGS[i]}" "${SETTINGS[i+1]}"
done
printf 'pm2 restart pm2-logrotate\npm2 save\n'
[[ "$MODE" == --apply ]] || exit 0

die() { printf 'setup-pm2-logrotate: %s\n' "$1" >&2; exit 1; }
[[ "$(id -un)" == jin ]] || die 'Run as jin, never root or sudo.'
[[ "$PM2_HOME" == "$HOME/.pm2" ]] || die 'PM2_HOME must be the jin home .pm2 directory.'
[[ -d "$PM2_HOME/logs" && -S "$PM2_HOME/rpc.sock" ]] ||
  die 'Existing PM2 daemon/socket and logs required; do not start a second daemon.'
for tool in pm2 gzip sha256sum flock stat df awk; do
  command -v "$tool" >/dev/null || die "Missing prerequisite: $tool"
done

# Serialize applies. A terminated script releases the kernel lock automatically.
exec 9>"$PM2_HOME/.imajin-logrotate.lock"
flock -n 9 || die 'Another setup is running.'

# Stop only the rotation module, never application processes, before snapshotting.
if pm2 describe pm2-logrotate >/dev/null 2>&1; then
  pm2 stop pm2-logrotate >/dev/null
fi

if [[ -e "$ARCHIVE" ]]; then
  [[ -f "$ARCHIVE/SHA256SUMS" ]] ||
    die 'Incomplete incident archive; inspect it and move it aside before retrying. Rotation module remains stopped.'
  (cd "$ARCHIVE" && sha256sum --check --status SHA256SUMS) ||
    die 'Incident archive verification failed; rotation module remains stopped.'
else
  # Include previous rotations too: the incident may already have rotated.
  shopt -s nullglob
  logs=("$PM2_HOME"/logs/prod-*.log* "$PM2_HOME"/logs/dev-*.log*)
  (( ${#logs[@]} > 0 )) || die 'No prod/dev logs found; refusing installation without an incident snapshot.'
  bytes=0
  for file in "${logs[@]}"; do
    [[ -f "$file" && ! -L "$file" ]] || die 'Expected regular, non-symlink prod/dev log files.'
    bytes=$(( bytes + $(stat -c %s -- "$file") ))
  done
  available=$(df -Pk -- "$PM2_HOME" | awk 'END {print $4 * 1024}')
  # Conservative: incompressible snapshot + first rotated copy + 1 GiB headroom.
  awk -v free="$available" -v needed="$((bytes * 2 + 1073741824))" \
    'BEGIN {exit !(free >= needed)}' ||
    die 'Insufficient free space for snapshot and first rotation (2x source bytes + 1 GiB required).'
  mkdir -m 700 -- "$ARCHIVE"
  for file in "${logs[@]}"; do
    target="$ARCHIVE/$(basename -- "$file").gz"
    # Never truncate, rename or unlink a live log here. Failure leaves the source intact.
    # stdin avoids gzip treating concurrent appends as a named-file size error.
    gzip -c < "$file" > "$target.partial"
    gzip -t -- "$target.partial"
    mv -- "$target.partial" "$target"
  done
  # Publish the completion manifest only after every snapshot is verified.
  (cd "$ARCHIVE" && sha256sum -- *.gz > SHA256SUMS.partial)
  mv -- "$ARCHIVE/SHA256SUMS.partial" "$ARCHIVE/SHA256SUMS"
fi

# Installation may start rotating with upstream defaults immediately. The
# independent verified snapshot above must therefore precede even installation.
pm2 install "$MODULE" >/dev/null
for (( i=0; i<${#SETTINGS[@]}; i+=2 )); do
  pm2 set "pm2-logrotate:${SETTINGS[i]}" "${SETTINGS[i+1]}" >/dev/null
done
pm2 restart pm2-logrotate >/dev/null
pm2 save >/dev/null
printf 'Configured rotation. Incident snapshot retained at %s; verify first rotation per deploy/README.md.\n' "$ARCHIVE"
