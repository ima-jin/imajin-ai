#!/usr/bin/env bash
# Hourly backups; daily read-only NAS check: pg-backup.sh --check
# Linux/Bash, GNU date/find, flock, pg_dump, gzip, rsync and OpenSSH required.
set -uo pipefail
umask 077

# CONFIRM against ~/bin/pg-backup.sh before installing. The live box is not
# accessible from the repo: unknown settings deliberately have no guessed value.
LOCAL_DIR="${LOCAL_DIR:-$HOME/backups/postgres}" # Candidate default; CONFIRM.
REMOTE_HOST="${REMOTE_HOST:-}" # Required: existing SSH alias for the Synology NAS.
REMOTE_DIR="${REMOTE_DIR:-}"   # Required: absolute backup directory on the NAS.
DATABASES="${DATABASES:-}"     # Required: space-separated pg_dump database names.
# libpq's PGHOST/PGPORT/PGUSER/PGPASSFILE are inherited; use the box's .pgpass.
export PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-10}"

log() {
  printf '[%s] %s\n' "$(date -u +%FT%TZ)" "$*"
}

validate_config() {
  if [[ "$LOCAL_DIR" != /* || "$LOCAL_DIR" == / ]]; then
    log 'CONFIG FAILED: LOCAL_DIR must be an absolute, non-root directory' >&2
    return 2
  fi
  # These closed alphabets also keep the SSH destination and remote shell path
  # literal. Use an SSH config alias for hosts needing special syntax/options.
  if [[ ! "$REMOTE_HOST" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$ ||
        ! "$REMOTE_DIR" =~ ^/[a-zA-Z0-9_./-]+$ || "$REMOTE_DIR" == / ||
        "/$REMOTE_DIR/" == *'/../'* ]]; then
    log 'CONFIG FAILED: set REMOTE_HOST and a safe absolute REMOTE_DIR' >&2
    return 2
  fi
  if [[ ! "$DATABASES" =~ ^[a-zA-Z0-9_][a-zA-Z0-9_-]*(\ [a-zA-Z0-9_][a-zA-Z0-9_-]*)*$ ]]; then
    log 'CONFIG FAILED: DATABASES must be space-separated simple database names' >&2
    return 2
  fi
  read -r -a DBS <<< "$DATABASES"
}

check_freshness() {
  local listing db path name day epoch newest cutoff failed=0
  # No dump, sync or prune in check mode. A failed SSH/listing is not fresh.
  if ! listing="$(ssh -o BatchMode=yes -o ConnectTimeout=10 -- "$REMOTE_HOST" \
    "find '$REMOTE_DIR' -maxdepth 1 -type f -name '*.sql.gz'")"; then
    log 'NAS CHECK FAILED: cannot list remote dumps' >&2
    return 1
  fi
  cutoff="$(date -u -d 'yesterday 00:00:00' +%s)" || return 1
  for db in "${DBS[@]}"; do
    newest=0
    while IFS= read -r path; do
      name="${path##*/}"
      # Accept legacy DATE_database names as well as our timestamped names.
      [[ "$name" == ????-??-??_"$db".sql.gz ||
         "$name" == ????-??-??_??????_"$db".sql.gz ]] || continue
      day="${name:0:10}"
      epoch="$(date -u -d "$day 00:00:00" +%s 2>/dev/null)" || continue
      if (( epoch > newest )); then newest="$epoch"; fi
    done <<< "$listing"
    if (( newest < cutoff )); then
      log "NAS STALE: $db missing or behind by more than 1 UTC day" >&2
      failed=1
    else
      log "NAS FRESH: $db"
    fi
  done
  return "$failed"
}

backup() {
  local stamp db temporary target failed=0
  mkdir -p -- "$LOCAL_DIR" || return 1
  # Serialize the whole dump/sync/prune operation, including overlapping cron.
  exec 9>"$LOCAL_DIR/.pg-backup.lock" || return 1
  if ! flock -n 9; then
    log 'BACKUP FAILED: another backup is running' >&2
    return 1
  fi
  stamp="$(date -u +%Y-%m-%d_%H%M%S)" || return 1
  for db in "${DBS[@]}"; do
    target="$LOCAL_DIR/${stamp}_${db}.sql.gz"
    # Never overwrite an already synced name: --ignore-existing assumes dumps
    # are immutable. Same-second retries must wait for the next invocation.
    if [[ -e "$target" ]]; then
      log "DUMP FAILED: $db filename already exists" >&2
      failed=1
      continue
    fi
    temporary="$(mktemp "$LOCAL_DIR/.pg-backup.XXXXXX.partial")" || return 1
    if pg_dump --no-password --dbname="$db" | gzip > "$temporary"; then
      mv -- "$temporary" "$target" || return 1
    else
      log "DUMP FAILED: $db" >&2
      rm -f -- "$temporary"
      failed=1
    fi
  done
  # Sync ALL completed local dumps, not only today's. Exclude directories,
  # partial dumps, lock files and unrelated files; never delete remote history.
  if rsync -az --ignore-existing --exclude='*/' --include='*.sql.gz' --exclude='*' \
    -e 'ssh -o BatchMode=yes -o ConnectTimeout=10' -- \
    "$LOCAL_DIR/" "$REMOTE_HOST:$REMOTE_DIR/"; then
    log 'rsync OK'
    # A nonzero/partial rsync never reaches prune. Newly completed dumps were
    # included above and the lock prevents another writer racing this prune.
    find "$LOCAL_DIR" -maxdepth 1 -type f -name '*.sql.gz' -mtime +30 -delete || return 1
  else
    log 'rsync FAILED' >&2
    return 1
  fi
  return "$failed"
}

case "${1:-}" in
  ''|--check) ;;
  *) log 'usage: pg-backup.sh [--check]' >&2; exit 2 ;;
esac
if (( $# > 1 )); then
  log 'usage: pg-backup.sh [--check]' >&2
  exit 2
fi
validate_config || exit $?
if [[ "${1:-}" == --check ]]; then
  check_freshness
else
  backup
fi
