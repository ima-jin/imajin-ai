import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const unit = read('deploy/warp-worker/warp-worker.service');
const config = parse(read('deploy/warp-worker/worker.yaml'));
const sudoers = read('deploy/warp-worker/warp-worker.sudoers');
const guide = read('docs/deploy/warp-worker.md');
const directive = name => unit.split('\n').filter(line => line.startsWith(`${name}=`))
  .map(line => line.slice(name.length + 1));

describe('imajin-ml worker deployment guardrails (#3678; not live acceptance)', () => {
  it('uses the exact non-reserved routing ID and a serial direct backend only', () => {
    expect(config.worker_id).toBe('imajin-ml');
    expect(config.worker_id.startsWith('warp')).toBe(false);
    expect(Object.keys(config.backend)).toEqual(['direct']);
    expect(config.max_concurrent_tasks).toBe(1);
    expect(config.cleanup).toBe(true);
    expect(config.backend.direct).toEqual({
      workspace_root: '/var/lib/warp-worker/workspaces',
      oz_path: '/usr/local/bin/oz',
    });
    expect(directive('ExecStart')).toEqual([
      '/usr/local/bin/oz-agent-worker --backend direct --worker-id imajin-ml --config-file /etc/warp-worker/worker.yaml',
    ]);
    expect(JSON.stringify(config)).not.toMatch(/docker|volumes|target_dir|api.key/i);
  });

  it('runs with a dedicated non-root account and protects host credential/device paths', () => {
    expect(directive('User')).toEqual(['warp-worker']);
    expect(directive('Group')).toEqual(['warp-worker']);
    for (const name of ['NoNewPrivileges', 'ProtectHome', 'PrivateTmp', 'PrivateDevices',
      'ProtectKernelTunables', 'ProtectKernelModules', 'ProtectKernelLogs',
      'ProtectControlGroups', 'RestrictSUIDSGID', 'RestrictRealtime', 'LockPersonality']) {
      expect(directive(name), name).toEqual(['true']);
    }
    expect(directive('ProtectSystem')).toEqual(['strict']);
    expect(directive('CapabilityBoundingSet')).toEqual(['']);
    expect(directive('AmbientCapabilities')).toEqual(['']);
    expect(directive('StateDirectoryMode')).toEqual(['0700']);
    expect(directive('UMask')).toEqual(['0077']);
    expect(directive('LimitCORE')).toEqual(['0']);
    expect(directive('InaccessiblePaths').at(0).split(' ')).toEqual([
      '-/run/docker.sock', '-/var/run/docker.sock', '-/run/containerd/containerd.sock', '-/etc/imajin', '-/etc/ssh',
    ]);
    expect(unit).not.toMatch(/^(?:BindPaths|BindReadOnlyPaths|SupplementaryGroups|ExecStartPre)=/m);
  });

  it('requires the provisioned runtime path with no optional key or alternate credential source', () => {
    expect(directive('EnvironmentFile')).toEqual(['/run/warp-worker-secrets/worker.env']);
    expect(directive('Environment')).toEqual([
      'HOME=/var/lib/warp-worker', 'PATH=/usr/local/bin:/usr/bin:/bin',
    ]);
    expect(unit).not.toMatch(/--api-key|WARP_API_KEY=|LoadCredential|SetCredential|PassEnvironment/);
    expect(config).not.toHaveProperty('api_key');
    expect(guide).toContain('**only permitted plaintext file path**');
    expect(guide).toContain('VAULT-OR-STOP');
    expect(guide).toContain('absent credentials fail startup');
    expect(guide).toContain('same-UID processes');
  });

  it('denies all sudo until sysbox has reviewed fixed commands rather than authorizing arbitrary root execution', () => {
    const policy = sudoers.split('\n').filter(line => line && !line.startsWith('#'));
    expect(policy).toEqual([
      'Defaults:warp-worker env_reset',
      'Defaults:warp-worker secure_path="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"',
      'warp-worker ALL=(ALL:ALL) !ALL',
    ]);
    expect(sudoers).not.toMatch(/NOPASSWD|SETENV|\*/);
    expect(guide).toContain('sudo -l -U warp-worker');
    expect(guide).toContain('Sysbox install/config remains operator-only');
  });

  it('keeps stopping effective for the worker and all task processes without restart-on-stop', () => {
    expect(directive('KillMode')).toEqual(['control-group']);
    expect(directive('Restart')).toEqual(['on-failure']);
    expect(directive('TimeoutStopSec')).toEqual(['30']);
    expect(directive('WantedBy')).toEqual(['multi-user.target']);
    expect(directive('RefuseManualStop')).toEqual([]);
    expect(guide).toContain('sudo systemctl disable --now warp-worker.service');
    expect(guide).toContain('60-second observation window');
    expect(guide).toContain('Cancel the\nqueued second run');
    expect(guide).toContain('must never enter `INPROGRESS`');
  });

  it('defines smoke/run-list evidence and keeps unobserved live acceptance pending', () => {
    expect(guide).toContain('**Not deployed.**');
    expect(guide).toContain('not a registration\nreceipt');
    expect(guide).toContain('--host imajin-ml --no-environment --no-computer-use --no-snapshot');
    expect(guide).toContain('oz run get <run-id> --output-format json');
    expect(guide).toContain('oz run list --output-format json');
    expect(guide).toContain('terminal `SUCCEEDED`');
    for (const label of ['Registered worker ID', 'Dedicated user', 'Vault import/grant/delivery',
      'Acting owner DID', 'Successful smoke run ID', 'Stop/disable timestamps']) {
      expect(guide.split('\n').find(line => line.startsWith(`- ${label}`))).toContain('**pending**');
    }
  });

  it('documents exact acting-owner registration, personal/org checks and no bearer-management fallback', () => {
    expect(guide).toContain("'x-acting-as': actingDid");
    expect(guide).toContain("method: 'PUT', credentials: 'same-origin', headers");
    expect(guide).toContain("JSON.stringify({ hosts: ['imajin-ml'] })");
    expect(guide).toContain('warp-worker-hosts:{actingDid}');
    expect(guide).toContain('Personal context must use\nthe personal DID');
    expect(guide).toContain('Agent/bearer management requests must return\n401/403');
    expect(guide).toContain('unauthorized org context must return 403 with no personal fallback');
    expect(guide).toContain('Other hosts exist; review replacement');
  });
});
