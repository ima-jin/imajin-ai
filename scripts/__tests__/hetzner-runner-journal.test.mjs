import { describe, expect, it } from 'vitest';
import { mkdtemp, writeFile, readFile, chmod, symlink, mkdir } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { readProtectedJson, signedJournal, protectedPath } from '../../deploy/hetzner-runner/runtime.mjs';

const identity = () => ({ did: 'did:imajin:controller', privateKey: randomBytes(32).toString('hex') });
// GitHub sets HOME=/github/home beneath writable container mounts. That is
// intentionally invalid for production custody; use the passwd account home.
const directory = () => mkdtemp(join(userInfo().homedir, '.hetzner-runner-test-'));

describe('protected append-only signed journal', () => {
  it('retains and verifies all cost/lifecycle observations across restarts', async () => {
    const dir = await directory();
    const path = join(dir, 'events.jsonl');
    const owner = identity();
    const journal = await signedJournal(path, owner);
    await journal.append({ event: 'vm.created', at: 1 });
    await journal.append({ event: 'vm.deleted', at: 2, cost: { estimatedEur: 0.2 } });
    expect(await journal.read()).toHaveLength(2);
    expect(await journal.read()).toHaveLength(2);
    await journal.close();
    const resumed = await signedJournal(path, owner);
    expect((await resumed.read()).map(item => item.event)).toEqual(['vm.created', 'vm.deleted']);
    await resumed.close();
    expect(await readFile(path, 'utf8')).not.toContain(owner.privateKey);
  });
  it('rejects tampered history rather than resetting its TTL observations', async () => {
    const dir = await directory(); const path = join(dir, 'events.jsonl');
    const journal = await signedJournal(path, identity());
    await journal.append({ event: 'runner.busy', at: 1 });
    const original = await readFile(path, 'utf8');
    await writeFile(path, original.replace('runner.busy', 'runner.idle'));
    await expect(journal.read()).rejects.toThrow('verification failed');
    await journal.close();
  });
  it('rejects a different journal signer', async () => {
    const dir = await directory(); const path = join(dir, 'events.jsonl');
    const journal = await signedJournal(path, identity());
    await journal.append({ event: 'runner.idle', at: 1 }); await journal.close();
    const foreign = await signedJournal(path, identity());
    await expect(foreign.read()).rejects.toThrow('verification failed'); await foreign.close();
  });
  it('rejects readable keys, symlinks, non-directories and writable ancestors', async () => {
    const dir = await directory(); const path = join(dir, 'identity.json');
    await writeFile(path, JSON.stringify(identity()), { mode: 0o600 });
    expect((await readProtectedJson(path)).did).toBe('did:imajin:controller');
    await chmod(path, 0o644); await expect(readProtectedJson(path)).rejects.toThrow('Unsafe');
    const link = join(dir, 'link'); await symlink(path, link);
    await expect(readProtectedJson(link)).rejects.toThrow('Unsafe');
    await expect(protectedPath(path, true)).rejects.toThrow('Unsafe');
    const nested = join(dir, 'nested'); await mkdir(nested, { mode: 0o700 });
    const child = join(nested, 'config.json'); await writeFile(child, '{}', { mode: 0o600 });
    await chmod(dir, 0o777); await expect(readProtectedJson(child)).rejects.toThrow('Unsafe controller parent');
  });
  it('redacts malformed protected JSON and invalid bootstrap identities', async () => {
    const dir = await directory(); const path = join(dir, 'invalid.json');
    await writeFile(path, '{', { mode: 0o600 });
    await expect(readProtectedJson(path)).rejects.toThrow('Invalid controller JSON');
    await expect(signedJournal(join(dir, 'events.jsonl'), { did: 'wrong', privateKey: randomBytes(32).toString('hex') })).rejects.toThrow('bootstrap identity unavailable');
  });
});
