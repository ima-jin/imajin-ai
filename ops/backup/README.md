# Postgres → NAS backup
`pg-backup.sh` is the repository-owned replacement for `~/bin/pg-backup.sh` on
imajin-server. Run it hourly; schedule `--check` daily using the existing daily
health-check schedule/alert delivery. This run does **not** install it.

The live script could not be read. **Confirm every setting against the box
before switching**; do not interpret candidate defaults as verified production
configuration:
- `LOCAL_DIR`: candidate `$HOME/backups/postgres`, **confirm** the current path.
- `REMOTE_HOST`: required, no guessed default; set the existing NAS SSH alias
  (the Synology mentioned in the incident). SSH config supplies user/port/key.
- `REMOTE_DIR`: required, no guessed default; set the current NAS directory.
  An absolute path using letters, digits, `_`, `.`, `/`, `-` is supported;
  whitespace, shell syntax, root and parent traversal are refused.
- `DATABASES`: required, no guessed default; copy the complete current
  space-separated database list. Names support letters, digits, `_`, `-`,
  without a leading `-`.
- `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSFILE`: inherit existing libpq configuration
  and `.pgpass` on the box; there are no script-specific connection defaults.
  `PGCONNECT_TIMEOUT` defaults to 10 seconds.

There are no credentials in this repo. Use the existing SSH key, known-hosts
entry and `.pgpass`; never disable SSH host-key checking. Keep configuration in
the backup account's existing protected environment/wrapper, not in this script.
The account needs local write/prune access, `pg_dump` access to every listed DB,
and NAS list/write access. Required Linux tools: Bash, GNU date/find, flock,
pg_dump, gzip, rsync and OpenSSH. The NAS must support `find -maxdepth`.

## Install from a reviewed revision (Jin, after merge)
From a separate checkout of the reviewed revision, as the existing backup user:
1. Capture the existing hourly and daily cron commands and their environment.
   Compare the live script before replacing anything:
   `diff -u "$HOME/bin/pg-backup.sh" ops/backup/pg-backup.sh`.
   Reconcile the DB list, paths, libpq settings, logging and alert destinations;
   preserve the existing 11:00 daily schedule (its timing race is not changed).
2. Set the confirmed variables in the protected cron environment/wrapper used
   by **both** the hourly backup and daily check. Ensure no other process writes
   the dump directory during this script's sync/prune; this script's invocations
   serialize with `$LOCAL_DIR/.pg-backup.lock`.
3. Check syntax with `bash -n ops/backup/pg-backup.sh` and run the offline test:
   `pnpm exec vitest run scripts/__tests__/pg-backup.test.mjs`.
4. Preserve the old script outside the dump directory, then install verbatim:
   `cp -p "$HOME/bin/pg-backup.sh" "$HOME/bin/pg-backup.sh.pre-3800"` and
   `install -m 0750 ops/backup/pg-backup.sh "$HOME/bin/pg-backup.sh"`.
   `cmp ops/backup/pg-backup.sh "$HOME/bin/pg-backup.sh"` must exit 0.
   Keep hourly cron pointed at that installed file and change the existing
   daily NAS check command to `"$HOME/bin/pg-backup.sh" --check`.
   Retain cron's existing log redirection and nonzero-exit alert delivery.
   Do not hand-edit the installed copy; future changes follow the same diff/install.

## Behavior and verification
- Each hourly run publishes `${DATE}_${database}.sql.gz` (UTC
  `DATE=YYYY-MM-DD_HHMMSS`) only after **both** pg_dump and gzip succeed.
  A failed dump returns nonzero but does not prevent older dumps catching up.
- Rsync transfers every top-level `*.sql.gz`, with `--ignore-existing`, including
  missed days. It excludes partial files, subdirectories and unrelated files.
  Dumps are immutable: do not reuse filenames or edit an already synced dump.
- Local `find ... -mtime +30` retention runs **only after rsync exits 0**;
  failed/partial transfers retain all local dumps and log `rsync FAILED`.
  No remote retention or deletion is performed.
- Daily `--check` only lists the NAS and returns 1 with `NAS STALE` if **any**
  configured DB has no dump or its newest filename date is older than yesterday
  UTC (more than 1 calendar day behind). Today and yesterday pass; SSH/listing
  failure returns 1 with `NAS CHECK FAILED`. It does not trust local timestamps
  or a single fresh DB to mask another missing DB. Existing daily alerting must
  consume this exit status/log. Legacy `YYYY-MM-DD_database.sql.gz` names are
  accepted too. This does not change the `MISSING_TODAY` race.

Post-merge checks, after the diff/install above:
- With the confirmed environment, run `"$HOME/bin/pg-backup.sh"`; expect exit 0
  and `rsync OK`, then run `"$HOME/bin/pg-backup.sh" --check`; expect exit 0 and
  one `NAS FRESH` line for each configured DB.
- Run `rsync -azn --ignore-existing --exclude='*/' --include='*.sql.gz' --exclude='*'
  --out-format='%n' -e 'ssh -o BatchMode=yes -o ConnectTimeout=10' --
  "$LOCAL_DIR/" "$REMOTE_HOST:$REMOTE_DIR/"` (one line); expect exit 0 and no
  dump filenames, including outage dates. This is read-only.
- Confirm the next scheduled daily invocation uses `--check` and its exit status
  reaches existing health/alert delivery. Test outages and stale/missing DBs with
  the offline fixture, not by interrupting production connectivity.
