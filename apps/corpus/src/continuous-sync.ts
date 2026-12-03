import { authenticateBootstrapIdentity } from '@imajin/auth';
import { createLogger } from '@imajin/logger';
import type { CorpusEngine } from './engine';
import type { CorpusSourceFreshness } from './engine/types';
import { GitHubAdapter } from './adapters/github';
import { LocalAdapter } from './adapters/local';
import { loadCorpusIdentity } from './lib/corpus-identity';
import { getAttestationInternalApiKey, markAttestationKeyUsedForForwarding } from './lib/attestation-key';
import { resolveWorkspacePath, validateSourcePath, workspaceRootForDid, type WorkspaceOptions } from './lib/workspace';
import { resolveGitRef } from './lib/git';

const log = createLogger('corpus');
const SYNC_ERROR = 'Automatic sync failed. Check corpus grants, connector authorization and source access.';

export async function authorizeBackgroundSync(source: CorpusSourceFreshness): Promise<string | undefined> {
  const did = process.env.CORPUS_VAULT_BOOTSTRAP_DID;
  const privateKey = process.env.CORPUS_VAULT_BOOTSTRAP_PRIVATE_KEY;
  const key = getAttestationInternalApiKey();
  const url = process.env.AUTH_SERVICE_URL;
  if (!did || !privateKey || !key || !url) throw new Error(SYNC_ERROR);
  const token = await authenticateBootstrapIdentity(url, { did, privateKey });
  const response = await fetch(`${url}/api/internal/corpus/credential`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'X-Corpus-Service-Token': `Bearer ${token}` },
    body: JSON.stringify({ source: source.source, ownerDid: source.ownerDid, credentialRef: source.credentialRef }),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(SYNC_ERROR);
  markAttestationKeyUsedForForwarding();
  const result = await response.json() as { credential?: string };
  return result.credential;
}

/** One daemon process; tick, webhook and manual routes share the engine flight. */
export class ContinuousSync {
  private readonly pending = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly engine: CorpusEngine,
    private readonly options: WorkspaceOptions = {},
    private readonly authorize = authorizeBackgroundSync,
    private readonly now = () => new Date(),
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick().catch(() => log.warn({}, 'Corpus scheduler tick failed')); }, 10_000);
    this.timer.unref();
    void this.tick().catch(() => log.warn({}, 'Corpus scheduler startup tick failed'));
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  async tick(): Promise<void> {
    const due = this.engine.listSources().filter(source => {
      const last = Math.max(Date.parse(source.lastSync) || 0, Date.parse(source.lastAttempt ?? '') || 0);
      return this.now().getTime() - last >= (source.syncIntervalMinutes ?? 15) * 60_000;
    });
    await Promise.all(due.map(source => this.enqueue(source)));
  }

  /** A delivery during a running sync schedules one trailing pass, not a lost update. */
  enqueue(source: CorpusSourceFreshness, webhook = false): Promise<void> {
    const key = JSON.stringify([source.ownerDid, source.source]);
    const current = this.pending.get(key);
    if (current) {
      if (webhook) this.again.add(key);
      return current;
    }
    const run = (): Promise<void> => {
      this.again.delete(key);
      return this.engine.runSourceSync(source.ownerDid, source.source, () => this.sync(source))
        .then(() => this.again.has(key) ? run() : undefined);
    };
    const promise = run().catch(() => {
      log.warn({}, 'Corpus automatic sync unavailable');
    }).finally(() => { this.pending.delete(key); this.again.delete(key); });
    this.pending.set(key, promise);
    return promise;
  }

  private async sync(target: CorpusSourceFreshness): Promise<void> {
    const did = target.ownerDid;
    const source = this.engine.status(did).sources.find(item => item.source === target.source);
    if (!source) return;
    const identity = loadCorpusIdentity();
    const actor = process.env.CORPUS_VAULT_BOOTSTRAP_DID;
    if (!identity || !actor) return;
    this.engine.recordSyncState(did, source.source, { lastAttempt: this.now().toISOString() }, actor);
    try {
      const credential = await this.authorize(source);
      this.engine.assertSourceAvailable(did, source.source);
      // Existing sources have already been crawled. Do not recrawl years of
      // history on the first delivery; overlap covers in-flight provider updates.
      const watermark = source.syncCursor ?? source.lastSync;
      const cursor = source.source.startsWith('github:') && watermark
        ? new Date(Date.parse(watermark) - 60_000).toISOString() : null;
      const result = source.source.startsWith('github:')
        ? await new GitHubAdapter(credential).sync(source.source, cursor, { limit: Number.MAX_SAFE_INTEGER, signal: AbortSignal.timeout(45_000) })
        : await this.syncWorkspace(source);
      this.engine.ingest(did, result.documents, 'ref' in result && typeof result.ref === 'string' ? result.ref : undefined, actor);
      this.engine.recordSourceState(did, source.source, source.credentialRef, undefined, actor, true);
      this.engine.recordSyncState(did, source.source, { syncCursor: result.cursor }, actor);
      void this.engine.embedPending(did).catch(() => {});
    } catch {
      // Provider/vault exceptions may carry credentials: record only this fixed text.
      this.engine.assertSourceAvailable(did, source.source);
      this.engine.recordSourceState(did, source.source, source.credentialRef, SYNC_ERROR, actor);
    }
  }

  private async syncWorkspace(source: CorpusSourceFreshness) {
    const path = resolveWorkspacePath(source.ownerDid, source.source, this.options);
    validateSourcePath(path, workspaceRootForDid(source.ownerDid, this.options));
    const result = await new LocalAdapter().sync(`local:${path}`, source.syncCursor ?? null);
    return { ...result, documents: result.documents.map(document => ({ ...document, source: source.source })), ref: resolveGitRef(path) };
  }
}
