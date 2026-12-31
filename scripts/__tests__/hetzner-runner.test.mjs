import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { parseArgs, validateConfig } from '../../deploy/hetzner-runner/config.mjs';
import { renderCloudInit } from '../../deploy/hetzner-runner/cloud-init.mjs';
import { controller, estimatedCost, managedRunner, managedServer } from '../../deploy/hetzner-runner/lifecycle.mjs';
import { fixture, rawConfig, archive } from './fixtures/hetzner-runner.mjs';

describe('operator command and validation', () => {
  it.each(['up', 'down', 'status', 'reap'])('accepts %s', action => {
    expect(parseArgs([action])).toEqual({ action, count: 1 });
  });
  it('accepts bounded count on up', () => { expect(parseArgs(['up', '--count', '5']).count).toBe(5); });
  it.each([[], ['launch'], ['status', '--count', '2'], ['up', '--count', '0'], ['up', '--count', '6'],
    ['up', '--count', '1.0'], ['up', '--count'], ['up', '--secret', 'value'], ['up', '--count', '2', 'extra']])('rejects invalid args %j', (...args) => {
    expect(() => parseArgs(args)).toThrow();
  });
  it('requires explicit acting owner, never session defaults or personal fallback', () => {
    const personal = validateConfig({ ...rawConfig(), ownerDid: 'did:imajin:personal' });
    const business = validateConfig(rawConfig());
    expect(business.ownerDid).toBe('did:imajin:business');
    expect(personal.owner).not.toBe(business.owner);
    expect(personal.vaultPurposes).not.toEqual(business.vaultPurposes);
    expect(() => validateConfig({ ...rawConfig(), ownerDid: undefined })).toThrow();
    expect(() => validateConfig({ ...rawConfig(), session: { handle: 'personal' } })).toThrow();
  });
  it.each([
    null, [], { unknown: true }, { ownerDid: 'other' }, { bootstrapPath: 'relative' }, { statePath: 'relative' },
    { authServiceUrl: 'http://jin.example/auth' }, { authServiceUrl: 'https://user@jin.example/auth' },
    { authServiceUrl: 'https://jin.example/auth?token=not-a-credential' }, { authServiceUrl: 'https://jin.example/auth#fragment' },
    { authServiceUrl: 'https://jin.example' }, { serverType: 'x;cmd' }, { location: '../other' },
    { appId: 0 }, { installationId: 1.2 }, { idleSeconds: 59 }, { idleSeconds: 3601 },
    { bootSeconds: 59 }, { bootSeconds: 3601 }, { maxSeconds: 86401 }, { maxSeconds: 100 },
    { maxHourlyEur: undefined }, { maxHourlyEur: 0 }, { maxHourlyEur: 11 }, { maxHourlyEur: Number.NaN },
    { sourceRef: 'main' }, { sourceRef: 'a'.repeat(39) },
  ])('rejects invalid configuration %j', changes => {
    expect(() => validateConfig(changes === null || Array.isArray(changes) ? changes : { ...rawConfig(), ...changes })).toThrow();
  });
});

describe('mocked one-action lifecycle', () => {
  it('creates N ephemeral JIT recipients; keeps JIT out of user-data, metadata and audit', async () => {
    const f = fixture();
    const output = await f.instance.up(2);
    expect(output.created).toHaveLength(2);
    expect(f.github.jit).toHaveBeenCalledTimes(2);
    expect(f.delivery.grant).toHaveBeenCalledTimes(2);
    const grant = f.delivery.grant.mock.calls[0][0];
    expect(grant).toMatchObject({ ownerDid: f.config.ownerDid, purpose: 'ci.hetzner.jit', expiresAt: f.now() + 900000 });
    expect(JSON.stringify(f.cloud.create.mock.calls)).not.toContain(grant.value);
    expect(JSON.stringify(f.events)).not.toContain(grant.value);
    expect(JSON.stringify(output)).not.toContain(grant.value);
    expect(f.cloud.create.mock.calls[0][0]).toMatchObject({ image: 'ubuntu-24.04', automount: false });
    expect((await f.instance.status()).servers).toHaveLength(2);
  });
  it('up refuses before spend when bootstrap prerequisites fail', async () => {
    const f = fixture();
    f.delivery.assertReady.mockRejectedValue(new Error('Supervision unavailable'));
    const instance = controller(f.config, f);
    await expect(instance.up()).rejects.toThrow('Supervision unavailable');
    expect(f.cloud.price).not.toHaveBeenCalled();
    expect(f.cloud.create).not.toHaveBeenCalled();
    expect(f.github.jit).not.toHaveBeenCalled();
  });
  it.each([0, 6, 1.1, Number.NaN])('rejects invalid count %s without spend', async count => {
    const f = fixture();
    await expect(f.instance.up(count)).rejects.toThrow();
    expect(f.delivery.assertReady).not.toHaveBeenCalled();
  });
  it('removes both resources after boot grace plus idle TTL', async () => {
    const f = fixture();
    await f.instance.up();
    await f.instance.reap();
    f.advance(600);
    await f.instance.reap();
    expect(f.cloud.remove).not.toHaveBeenCalled();
    f.advance(300);
    await f.instance.reap();
    expect(f.cloud.remove).toHaveBeenCalledWith(1);
    expect(f.github.remove).toHaveBeenCalledWith(100);
    expect(f.events.find(event => event.event === 'vm.deleted')).toMatchObject({ reason: 'idle-ttl', cost: { billedHours: 1, estimatedEur: 0.2 } });
  });
  it('never kills a busy job at idle TTL; busy observation resets the idle clock', async () => {
    const f = fixture();
    await f.instance.up();
    await f.instance.reap();
    f.advance(1000); f.runners[0].busy = true;
    await f.instance.reap();
    f.advance(1000);
    await f.instance.reap();
    expect(f.cloud.remove).not.toHaveBeenCalled();
    f.runners[0].busy = false;
    await f.instance.reap();
    f.advance(599); await f.instance.reap();
    expect(f.cloud.remove).not.toHaveBeenCalled();
    f.advance(1); await f.instance.reap();
    expect(f.cloud.remove).toHaveBeenCalledOnce();
  });
  it('bounds a hung busy VM by maximum lifetime', async () => {
    const f = fixture(); await f.instance.up(); f.runners[0].busy = true;
    f.advance(21600); await f.instance.reap();
    expect(f.events.find(event => event.event === 'vm.deleted').reason).toBe('maximum-lifetime');
  });
  it('cleans up boot failures, powered-off VMs and missing runners', async () => {
    const f = fixture(); await f.instance.up();
    f.servers[0].status = 'off'; f.runners.length = 0;
    await f.instance.reap(); f.advance(1000); await f.instance.reap();
    expect(f.cloud.remove).toHaveBeenCalledOnce();
  });
  it('down is idempotent and cleans orphan registrations', async () => {
    const f = fixture(); await f.instance.up(2);
    f.servers.splice(0, 1);
    expect((await f.instance.status()).orphanRunners).toHaveLength(1);
    await f.instance.down(); await f.instance.down();
    expect(f.servers).toHaveLength(0); expect(f.runners).toHaveLength(0);
  });
  it('never touches the existing imajin-ml or another owner', async () => {
    const f = fixture(); await f.instance.up();
    const server = structuredClone(f.servers[0]); server.id = 900; server.labels.owner = 'foreign';
    const runner = structuredClone(f.runners[0]); runner.id = 901; runner.labels = [];
    const ml = { id: 902, name: 'imajin-ml', labels: [{ name: 'imajin-self-hosted' }] };
    f.servers.push(server); f.runners.push(runner, ml);
    await f.instance.down();
    expect(f.cloud.remove).not.toHaveBeenCalledWith(900);
    expect(f.github.remove).not.toHaveBeenCalledWith(901);
    expect(f.github.remove).not.toHaveBeenCalledWith(902);
    expect(managedServer({ ...server, id: -1 }, f.config)).toBe(false);
    expect(managedRunner({ ...ml, id: -1 }, f.config)).toBe(false);
  });
  it('rolls back all known resources on delivery refusal, with value-free errors', async () => {
    const f = fixture();
    f.delivery.grant.mockRejectedValue(new Error('provider diagnostics'));
    await expect(f.instance.up()).rejects.toThrow('known resources removed');
    expect(f.servers).toHaveLength(0); expect(f.runners).toHaveLength(0);
    expect(JSON.stringify(f.events)).not.toContain('provider diagnostics');
  });
  it('removes VMs even if deregistration is refused; retries the orphan', async () => {
    const f = fixture(); await f.instance.up();
    f.github.remove.mockRejectedValueOnce(new Error('refused'));
    await expect(f.instance.down()).rejects.toThrow('Cleanup incomplete');
    expect(f.servers).toHaveLength(0); expect(f.runners).toHaveLength(1);
    await f.instance.reap(); expect(f.runners).toHaveLength(0);
  });
  it('retries an unsuccessful VM delete without losing history', async () => {
    const f = fixture(); await f.instance.up();
    f.cloud.remove.mockRejectedValueOnce(new Error('refused'));
    await expect(f.instance.down()).rejects.toThrow();
    await f.instance.down();
    expect(f.events.map(event => event.event)).toContain('vm.cleanup-pending');
    expect(f.events.map(event => event.event)).toContain('vm.deleted');
  });
  it('does not create on price/archive error', async () => {
    const f = fixture(); f.cloud.price.mockRejectedValue(new Error('ceiling'));
    await expect(f.instance.up()).rejects.toThrow();
    expect(f.cloud.create).not.toHaveBeenCalled();
  });
  it('handles JIT refusal and ambiguous server create without false success', async () => {
    const f = fixture(); f.github.jit.mockRejectedValue(new Error('refused'));
    await expect(f.instance.up()).rejects.toThrow();
    expect(f.cloud.remove).toHaveBeenCalledOnce();
    f.cloud.create.mockRejectedValue(new Error('timeout'));
    await expect(f.instance.up()).rejects.toThrow('ambiguous creates');
  });
  it('reports pending rollback cleanup', async () => {
    const f = fixture(); f.delivery.grant.mockRejectedValue(new Error('refused'));
    f.cloud.remove.mockRejectedValue(new Error('refused'));
    await expect(f.instance.up()).rejects.toThrow('cleanup pending');
  });
  it('fails closed on untrusted time metadata', async () => {
    const f = fixture(); await f.instance.up(); f.servers[0].created = 'invalid';
    await expect(f.instance.reap()).rejects.toThrow('Reap incomplete');
    expect(f.cloud.remove).not.toHaveBeenCalled();
  });
  it('does not infer idle during GitHub outage but down still attempts VM deletion', async () => {
    const f = fixture(); await f.instance.up(); f.github.list.mockRejectedValue(new Error('outage'));
    f.advance(1000);
    await expect(f.instance.reap()).rejects.toThrow('Reap incomplete');
    expect(f.cloud.remove).not.toHaveBeenCalled();
    await expect(f.instance.down()).rejects.toThrow('Cleanup incomplete');
    expect(f.cloud.remove).toHaveBeenCalledOnce();
  });
  it('retains the hard lifetime ceiling even when GitHub is unreachable', async () => {
    const f = fixture(); await f.instance.up(); f.github.list.mockRejectedValue(new Error('outage'));
    f.advance(21600);
    await expect(f.instance.reap()).rejects.toThrow('Reap incomplete');
    expect(f.cloud.remove).toHaveBeenCalledOnce();
  });
  it('does not let an audit-write failure strand a VM during emergency down', async () => {
    const f = fixture(); await f.instance.up();
    f.audit.append.mockRejectedValue(new Error('disk unavailable'));
    await expect(f.instance.down()).rejects.toThrow('Cleanup incomplete');
    expect(f.cloud.remove).toHaveBeenCalledOnce();
  });
});

describe('cost and public bootstrap', () => {
  it('rounds billable hours up and never presents an invoice', () => {
    expect(estimatedCost('2026-12-30T00:00:00Z', Date.parse('2026-12-30T01:00:01Z'), 0.2)).toMatchObject({ billedHours: 2, estimatedEur: 0.4 });
    expect(() => estimatedCost('invalid', Date.now(), 0.2)).toThrow();
    expect(() => estimatedCost('2026-12-30', Date.now(), 0)).toThrow();
  });
  it('renders valid credential-free cloud-init with tmpfs, Docker and a hard poweroff timer', () => {
    const rendered = renderCloudInit(validateConfig(rawConfig()), archive());
    const data = parse(rendered);
    expect(data.packages).toContain('docker.io');
    expect(data.runcmd.some(command => command[0] === 'mount' && command.includes('tmpfs'))).toBe(true);
    expect(data.write_files[0].content).toContain('OnBootSec=21600s');
    expect(rendered).not.toMatch(/PRIVATE KEY|Bearer |jitconfig|HETZNER_TOKEN|GITHUB_APP_KEY|root_password|AUTH_PRIVATE_KEY/);
    expect(rendered).not.toContain('sudo');
    expect(data.users[0].lock_passwd).toBe(true);
  });
  it.each([
    { url: 'http://github.com/actions/runner/file', sha256: 'x' },
    { url: 'https://other.example/file', sha256: 'x' },
    { sha256: 'not-a-digest' },
  ])('rejects unpinned bootstrap %j', change => {
    expect(() => renderCloudInit({ maxSeconds: 1000 }, { ...archive(), ...change })).toThrow();
  });
  it('rejects invalid lifetime', () => { expect(() => renderCloudInit({ maxSeconds: 0 }, archive())).toThrow(); });
  it('documents the phone command, blocker and concrete post-merge checks', () => {
    const book = readFileSync(new URL('../../docs/ops/hetzner-runners.md', import.meta.url), 'utf8');
    expect(book).toContain('From Ryan’s phone');
    expect(book).toContain('bash scripts/hetzner-runner up');
    expect(book).toContain('generate-jitconfig');
    expect(book).toContain('box claim');
    expect(book).toContain('Post-merge verify');
    expect(book).toContain('total_count');
    expect(book).toContain('VM deletion');
  });
});
