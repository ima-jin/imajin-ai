import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';

const root = resolve(import.meta.dirname, '../..');
const script = join(root, 'ops/backup/pg-backup.sh');
const temporaryDirs = [];
afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'pg-backup-test-'));
  temporaryDirs.push(dir);
  const bin = join(dir, 'bin');
  const local = join(dir, 'local dumps');
  const remote = join(dir, 'nas');
  const events = join(dir, 'events');
  for (const path of [bin, local, remote]) mkdirSync(path);
  const executable = (name, body) => {
    const path = join(bin, name);
    writeFileSync(path, `#!/usr/bin/env bash\nset -eu\n${body}\n`);
    chmodSync(path, 0o755);
  };
  executable('pg_dump', `
printf 'dump %s\\n' "$*" >> "$EVENTS"
printf 'fixture SQL\\n'
exit "\${DUMP_EXIT:-0}"`);
  executable('rsync', `
printf 'sync\\n' >> "$EVENTS"
if [[ "\${SYNC_EXIT:-0}" != 0 ]]; then exit "$SYNC_EXIT"; fi
/usr/bin/rsync "$@"
exit "\${SYNC_EXIT_AFTER:-0}"`);
  // Real rsync sender/receiver, but transport stays entirely on this machine.
  // No production database, NAS, SSH key, .pgpass or network is used.
  executable('ssh', `
printf 'ssh\\n' >> "$EVENTS"
if [[ "\${SSH_EXIT:-0}" != 0 ]]; then exit "$SSH_EXIT"; fi
while (( $# )) && [[ "$1" != fixture-nas ]]; do shift; done
shift
if [[ "$1" == rsync ]]; then exec /usr/bin/rsync "\${@:2}"; fi
exec bash -c "$*"`);
  executable('date', `
case "$*" in
  '-u +%Y-%m-%d_%H%M%S') printf '%s\\n' "\${STAMP:-2026-12-30_120000}" ;;
  '-u -d yesterday 00:00:00 +%s') /usr/bin/date -u -d '2026-12-29 00:00:00' +%s ;;
  *) exec /usr/bin/date "$@" ;;
esac`);
  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, EVENTS: events,
    LOCAL_DIR: local, REMOTE_HOST: 'fixture-nas', REMOTE_DIR: remote,
    DATABASES: 'app app_dev',
  };
  const run = (overrides = {}, args = []) => {
    const result = spawnSync('bash', [script, ...args], {
      env: { ...env, ...overrides }, encoding: 'utf8', timeout: 10_000,
    });
    expect(result.error).toBeUndefined();
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const dump = (base, name, { old = false, content = 'backlog SQL' } = {}) => {
    const path = join(base, name);
    writeFileSync(path, gzipSync(content));
    if (old) {
      const time = new Date(Date.now() - 40 * 86_400_000);
      utimesSync(path, time, time);
    }
    return path;
  };
  return { dir, bin, local, remote, env, run, dump, executable,
    events: () => existsSync(events) ? readFileSync(events, 'utf8') : '' };
}

describe('repository-owned hourly Postgres backup', () => {
  it('passes Bash syntax and ShellCheck; documents diff/install and daily scheduling', () => {
    for (const [command, args] of [['bash', ['-n', script]], ['shellcheck', [script]]]) {
      const result = spawnSync(command, args, { encoding: 'utf8' });
      expect(result.error).toBeUndefined();
      expect(result.stdout + result.stderr).toBe('');
      expect(result.status).toBe(0);
    }
    const readme = readFileSync(join(root, 'ops/backup/README.md'), 'utf8');
    expect(readme).toContain('diff -u "$HOME/bin/pg-backup.sh" ops/backup/pg-backup.sh');
    expect(readme).toContain('install -m 0750 ops/backup/pg-backup.sh "$HOME/bin/pg-backup.sh"');
    expect(readme).toContain('cmp ops/backup/pg-backup.sh "$HOME/bin/pg-backup.sh"');
    expect(readme).toContain('daily NAS check command to `"$HOME/bin/pg-backup.sh" --check`');
  });

  it('catches up missed days on first recovery, preserves remote files, then prunes old synced dumps', () => {
    const f = fixture();
    const old = '2026-10-01_120000_app.sql.gz';
    const missed = ['2026-12-28_120000_app.sql.gz', '2026-12-29_120000_app_dev.sql.gz'];
    f.dump(f.local, old, { old: true });
    for (const name of missed) f.dump(f.local, name);
    const existing = missed[0];
    f.dump(f.remote, existing, { content: 'immutable existing NAS dump' });
    const remoteBefore = readFileSync(join(f.remote, existing));
    writeFileSync(join(f.local, 'notes.txt'), 'not a dump');
    writeFileSync(join(f.local, '.incomplete.partial'), 'unfinished');
    mkdirSync(join(f.local, 'nested.sql.gz'));
    f.dump(join(f.local, 'nested.sql.gz'), 'hidden.sql.gz');
    const outage = f.run({ SYNC_EXIT: '12' });
    expect(outage.status).toBe(1);
    expect(outage.output).toContain('rsync FAILED');
    expect(existsSync(join(f.local, old))).toBe(true);
    const recovered = f.run({ STAMP: '2026-12-30_130000' });
    expect(recovered.status).toBe(0);
    expect(recovered.output).toContain('rsync OK');
    expect(readdirSync(f.remote).sort()).toEqual([
      old, ...missed,
      '2026-12-30_120000_app.sql.gz', '2026-12-30_120000_app_dev.sql.gz',
      '2026-12-30_130000_app.sql.gz', '2026-12-30_130000_app_dev.sql.gz',
    ].sort());
    expect(readFileSync(join(f.remote, existing))).toEqual(remoteBefore);
    expect(existsSync(join(f.local, old))).toBe(false);
    expect(existsSync(join(f.remote, old))).toBe(true);
    expect(existsSync(join(f.local, missed[1]))).toBe(true);
    expect(existsSync(join(f.local, 'notes.txt'))).toBe(true);
    expect(gunzipSync(readFileSync(join(f.remote, '2026-12-30_130000_app.sql.gz'))).toString()).toBe('fixture SQL\n');
    expect(statSync(join(f.local, '2026-12-30_130000_app.sql.gz')).mode & 0o777).toBe(0o600);
    expect(f.events()).toContain('dump --no-password --dbname=app_dev');
  });

  it.each([23, 24, 255])('retains every old dump and logs failure when rsync returns %s', code => {
    const f = fixture();
    const old = f.dump(f.local, '2026-10-01_120000_app.sql.gz', { old: true });
    const result = f.run({ SYNC_EXIT: String(code) });
    expect(result.status).toBe(1);
    expect(result.output).toContain('rsync FAILED');
    expect(existsSync(old)).toBe(true);
    expect(readdirSync(f.remote)).toEqual([]);
  });

  it('retains old dumps on a real rsync transport failure', () => {
    const f = fixture();
    const old = f.dump(f.local, '2026-10-01_120000_app.sql.gz', { old: true });
    expect(f.run({ SSH_EXIT: '255' })).toMatchObject({ status: 1, output: expect.stringContaining('rsync FAILED') });
    expect(existsSync(old)).toBe(true);
  });

  it('does not prune even when some files arrived before a nonzero rsync exit', () => {
    const f = fixture();
    const name = '2026-10-01_120000_app.sql.gz';
    const old = f.dump(f.local, name, { old: true });
    expect(f.run({ SYNC_EXIT_AFTER: '23' })).toMatchObject({
      status: 1, output: expect.stringContaining('rsync FAILED'),
    });
    expect(existsSync(join(f.remote, name))).toBe(true);
    expect(existsSync(old)).toBe(true);
  });

  it.each(['pg_dump', 'gzip'])('does not publish a partial dump when %s fails but still syncs backlog', command => {
    const f = fixture();
    f.dump(f.local, '2026-12-28_120000_app.sql.gz');
    const overrides = command === 'pg_dump' ? { DUMP_EXIT: '1' } : {};
    if (command === 'gzip') f.executable('gzip', 'printf partial; exit 1');
    const result = f.run(overrides);
    expect(result.status).toBe(1);
    expect(result.output).toContain('DUMP FAILED');
    expect(result.output).toContain('rsync OK');
    expect(readdirSync(f.remote)).toEqual(['2026-12-28_120000_app.sql.gz']);
    expect(readdirSync(f.local).some(name => name.endsWith('.partial'))).toBe(false);
  });

  it('does not overwrite or resync an immutable same-second filename', () => {
    const f = fixture();
    expect(f.run().status).toBe(0);
    const name = '2026-12-30_120000_app.sql.gz';
    const before = readFileSync(join(f.local, name));
    expect(f.run()).toMatchObject({ status: 1, output: expect.stringContaining('filename already exists') });
    expect(readFileSync(join(f.local, name))).toEqual(before);
    expect(readFileSync(join(f.remote, name))).toEqual(before);
  });

  it('refuses an overlapping backup before dump, sync or prune', () => {
    const f = fixture();
    const old = f.dump(f.local, '2026-10-01_120000_app.sql.gz', { old: true });
    const result = spawnSync('flock', [join(f.local, '.pg-backup.lock'), 'bash', script], {
      env: f.env, encoding: 'utf8', timeout: 10_000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('another backup is running');
    expect(f.events()).toBe('');
    expect(existsSync(old)).toBe(true);
  });

  it.each([
    { LOCAL_DIR: '/' }, { LOCAL_DIR: 'relative' },
    { REMOTE_HOST: '' }, { REMOTE_HOST: '-oProxyCommand=bad' },
    { REMOTE_HOST: 'nas;bad' }, { REMOTE_DIR: '' }, { REMOTE_DIR: '/' },
    { REMOTE_DIR: 'relative' }, { REMOTE_DIR: '/backup/../other' },
    { REMOTE_DIR: "/backup/'bad" }, { REMOTE_DIR: '/backup space' },
    { DATABASES: '' }, { DATABASES: '-bad' }, { DATABASES: 'app;bad' },
    { DATABASES: 'app\nother' }, { DATABASES: 'app other/bad' },
  ])('rejects invalid configuration before any external work: %j', overrides => {
    const f = fixture();
    expect(f.run(overrides)).toMatchObject({ status: 2, output: expect.stringContaining('CONFIG FAILED') });
    expect(f.events()).toBe('');
  });

  it.each([['--unknown'], ['--check', 'extra']])('rejects invalid arguments %j', (...args) => {
    const f = fixture();
    expect(f.run({}, args)).toMatchObject({ status: 2, output: expect.stringContaining('usage:') });
    expect(f.events()).toBe('');
  });
});

describe('daily NAS freshness (read-only)', () => {
  it('accepts existing date-only filenames without confusing underscore database suffixes', () => {
    const f = fixture();
    f.dump(f.remote, '2026-12-30_app.sql.gz');
    f.dump(f.remote, '2026-12-29_app_dev.sql.gz');
    expect(f.run({}, ['--check']).status).toBe(0);
    rmSync(join(f.remote, '2026-12-30_app.sql.gz'));
    f.dump(f.remote, '2026-12-30_other_app.sql.gz');
    expect(f.run({}, ['--check'])).toMatchObject({
      status: 1, output: expect.stringContaining('NAS STALE: app'),
    });
  });

  it.each(['2026-12-30', '2026-12-29'])('accepts %s for every DB without requiring today', day => {
    const f = fixture();
    for (const db of ['app', 'app_dev']) f.dump(f.remote, `${day}_010000_${db}.sql.gz`);
    const result = f.run({}, ['--check']);
    expect(result.status).toBe(0);
    expect(result.output).toContain('NAS FRESH: app');
    expect(result.output).toContain('NAS FRESH: app_dev');
    expect(f.events()).toBe('ssh\n');
    expect(readdirSync(f.local)).toEqual([]);
  });

  it.each(['stale', 'missing', 'invalid-date', 'wrong-database'])('flags a %s DB even while another DB is fresh', state => {
    const f = fixture();
    f.dump(f.remote, '2026-12-30_120000_app.sql.gz');
    if (state === 'stale') f.dump(f.remote, '2026-12-28_235959_app_dev.sql.gz');
    if (state === 'invalid-date') f.dump(f.remote, '2026-99-99_120000_app_dev.sql.gz');
    if (state === 'wrong-database') f.dump(f.remote, '2026-12-30_120000_other_app_dev_extra.sql.gz');
    const old = f.dump(f.local, '2026-10-01_120000_app_dev.sql.gz', { old: true });
    const result = f.run({}, ['--check']);
    expect(result.status).toBe(1);
    expect(result.output).toContain('NAS FRESH: app');
    expect(result.output).toContain('NAS STALE: app_dev');
    expect(f.events()).toBe('ssh\n');
    expect(existsSync(old)).toBe(true);
  });

  it('flags an empty NAS and an inaccessible NAS, never trusting fresh local dumps', () => {
    const f = fixture();
    f.dump(f.local, '2026-12-30_120000_app.sql.gz');
    expect(f.run({}, ['--check'])).toMatchObject({ status: 1, output: expect.stringContaining('NAS STALE') });
    expect(f.run({ SSH_EXIT: '255' }, ['--check'])).toMatchObject({
      status: 1, output: expect.stringContaining('NAS CHECK FAILED'),
    });
    expect(f.events()).toBe('ssh\nssh\n');
  });
});
