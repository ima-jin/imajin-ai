/**
 * Envelope provisioner (#1933, RFC-31 v2).
 *
 * Turns the hand-built NanoClaw first boot (#1932 -> PR #1960) into a
 * repeatable flow: mint identity + issue minimal grants + assemble the RFC-31
 * envelope via `@imajin/claw-envelope`, recording every step so a
 * half-failed provision is legible, not silent. Reuses existing primitives
 * rather than re-implementing them:
 *   - identity mint: `mintAgentIdentity()` (itself extracted from the
 *     pre-existing `POST /auth/api/agents`, #1933 refactor)
 *   - grants: `issueGrant()` / `revokeGrant()` (#1882, unchanged)
 *   - envelope: `generateEnvelope()` + `renderNanoClaw()`/`renderOpenClaw()` (`@imajin/claw-envelope`)
 *
 * `harness: 'openclaw'` renders via `@imajin/claw-envelope`'s
 * `renderOpenClaw()` (imajin-ai#2186, RFC-31 Phase 1) — identity, grants, and
 * envelope rendering all proceed normally for both harnesses now. A harness
 * outside this closed set still fails loudly at the render step (`steps`
 * log), never a silent no-op.
 */
import { desc, eq, and, isNull } from 'drizzle-orm';
import { db, identities, attestations, agentProvisions, type AgentProvisionRow, type AgentProvisionStep, type AgentProvisionEnvelopeManifest } from '@/src/db';
import { generateId } from '@/src/lib/kernel/id';
import { mintAgentIdentity, validateHandle, MintAgentIdentityError, type MintAgentIdentityResult } from './agent-identity';
import { defaultAgentHandle } from './agent-handle';
import { issueGrant, revokeGrant, listGrantsForAgent } from './grants';
import { generateEnvelope, renderNanoClaw, renderOpenClaw, verifyOpenClawNotifications, validateIntentScopes, validateStaffWorkspaceConfig, validateMemoryEmbeddings, type MemoryEmbeddingChoice, type ContextEnvelopeInput, type BrainVia, type RenderedTree, type StaffWorkspaceConfig } from '@imajin/claw-envelope';
import { resolveStaffWorkspace } from './staff-template-source';
import { publish } from '@imajin/bus';
import { createLogger } from '@imajin/logger';
import { nodeUrl } from '@/src/lib/http/node-url';
import { getMcpResource } from '@/src/lib/mcp/oauth-config';
import { revokeAgent } from './agent-lifecycle';
import { needsProvisionWakeHook, prepareProvisionWakeHook } from './provision-wake-hook';
import { isActiveOrgEmployee, isEmployeeProvisionAdmin } from './agent-employee';

const log = createLogger('kernel');

export class ProvisionError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
    this.name = 'ProvisionError';
  }
}

async function prepareWakeForRow(row: AgentProvisionRow, steps: AgentProvisionStep[]): Promise<AgentProvisionStep[]> {
  if (!needsProvisionWakeHook(row)) return steps;
  try { await prepareProvisionWakeHook(row.id, row.servingDid); }
  catch { throw new ProvisionError('Unable to prepare sealed wake hook', 409); }
  return (await getProvision(row.id))!.steps;
}

function provisionModel(input: CreateProvisionInput, workspace?: StaffWorkspaceConfig, memoryEmbeddings?: MemoryEmbeddingChoice) {
  return {
    provider: input.model?.provider ?? 'anthropic:claude',
    via: input.model?.via ?? 'kernel-passthrough',
    ...(memoryEmbeddings ? { memoryEmbeddings } : {}),
    ...(workspace ? { workspace } : {}),
  };
}

export type ProvisionHarness = 'nanoclaw' | 'openclaw';
export type ProvisionPlacement = 'hosted' | 'local';

const SUPPORTED_HARNESSES: readonly ProvisionHarness[] = ['nanoclaw', 'openclaw'];
const SUPPORTED_PLACEMENTS: readonly ProvisionPlacement[] = ['hosted', 'local'];

export interface CreateProvisionInput {
  memoryEmbeddings?: unknown;
  workspace?: unknown;
  /** The DID the new agent will belong to. The route layer must have already verified the caller acts directly as this DID. */
  servingDid: string;
  /** Human who authenticated, not the effective org delegator. */
  actorDid?: string;
  /** Optional active human member. Third-party assignments require employee consent. */
  employeeDid?: unknown;
  name: string;
  handle?: string;
  harness: ProvisionHarness;
  placement: ProvisionPlacement;
  scopes: readonly string[];
  model?: { provider?: string; via?: BrainVia };
  idempotencyKey?: string;
}

export interface CreateProvisionResult {
  provision: AgentProvisionRow;
  /** Response-only: never attach this to a row, step, bundle or event. */
  keypair?: MintAgentIdentityResult['keypair'];
}

function provisionResult(provision: AgentProvisionRow, keypair?: MintAgentIdentityResult['keypair']): CreateProvisionResult {
  return { provision, ...(keypair ? { keypair } : {}) };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function nowIso(): string {
  return new Date().toISOString();
}

function provisionWorkspaceConfig(value: unknown, harness: ProvisionHarness): StaffWorkspaceConfig | undefined {
  if (value === undefined) return undefined;
  if (harness !== 'openclaw') throw new ProvisionError('Staff workspace requires OpenClaw', 400);
  try { return validateStaffWorkspaceConfig(value); }
  catch (error) { throw new ProvisionError(errorMessage(error), 400); }
}

function provisionMemoryConfig(value: unknown, harness: ProvisionHarness): MemoryEmbeddingChoice | undefined {
  if (value === undefined) return undefined;
  if (harness !== 'openclaw') throw new ProvisionError('Memory embeddings require OpenClaw', 400);
  try { return validateMemoryEmbeddings(value); }
  catch { throw new ProvisionError('Invalid memoryEmbeddings: supply only an explicit supported connector and model', 400); }
}

export function validateHarness(harness: unknown): asserts harness is ProvisionHarness {
  if (typeof harness !== 'string' || !SUPPORTED_HARNESSES.includes(harness as ProvisionHarness)) {
    throw new ProvisionError(`harness must be one of: ${SUPPORTED_HARNESSES.join(', ')}`, 400);
  }
}

export function validatePlacement(placement: unknown): asserts placement is ProvisionPlacement {
  if (typeof placement !== 'string' || !SUPPORTED_PLACEMENTS.includes(placement as ProvisionPlacement)) {
    throw new ProvisionError(`placement must be one of: ${SUPPORTED_PLACEMENTS.join(', ')}`, 400);
  }
}

/** Reconstruct the pure `ContextEnvelopeInput` this provision's envelope was (or will be) rendered from, purely from stored, non-secret row fields — deterministic, no DB round trip for prose. */
function envelopeInputFromRow(row: Pick<AgentProvisionRow, 'agentDid' | 'servingDid' | 'handle' | 'scopes' | 'model'>): ContextEnvelopeInput {
  if (!row.agentDid) {
    throw new ProvisionError('Provision has no agent identity yet', 409);
  }
  const model = row.model as { provider: string; via: BrainVia; memoryEmbeddings?: MemoryEmbeddingChoice };
  return {
    agentDid: row.agentDid,
    ownerDid: row.servingDid,
    handle: row.handle,
    intent: {
      memoryEmbeddings: model.memoryEmbeddings,
      scopes: row.scopes as string[],
      busRoutes: [{ eventType: 'chat.message.received', description: 'Inbound DM dispatch to the runtime.' }],
      brain: {
        placement: 'hosted',
        provider: model.provider,
        via: model.via,
      },
      purpose: `Agent provisioned for ${row.servingDid}.`,
    },
  };
}

/** Read-only projection: never trust the provision's historical grantId/scopes as live authority. */
export async function provisionGrantRefs(row: Pick<AgentProvisionRow, 'agentDid' | 'servingDid'>) {
  if (!row.agentDid) return [];
  const grants = await listGrantsForAgent(row.agentDid);
  return grants
    .filter(grant => grant.agentDid === row.agentDid && grant.delegatorDid === row.servingDid
      && grant.status === 'active' && !grant.revokedAt && Date.parse(grant.expiresAt) > Date.now())
    .flatMap(grant => grant.capabilities.map(capability => ({ capability, grantId: grant.grantId })));
}

/** Resolve owner-configured policy at its pin on every bundle render; never vendor or cache credentials. */
export async function renderEnvelopeForRow(row: AgentProvisionRow): Promise<RenderedTree> {
  if (row.bindingStatus && row.bindingStatus !== 'accepted') {
    throw new ProvisionError('Employee acceptance required', 409);
  }
  const input = envelopeInputFromRow(row);
  const config = (row.model as { workspace?: StaffWorkspaceConfig }).workspace;
  const workspace = config ? await resolveStaffWorkspace(row.servingDid, row.displayName ?? row.handle, config) : undefined;
  const envelope = generateEnvelope({ ...input, delegationGrants: await provisionGrantRefs(row),
    ...(workspace ? { staffWorkspace: workspace } : {}) });
  if (row.harness === 'nanoclaw') return renderNanoClaw(envelope);
  if (row.harness === 'openclaw') {
    const rendered = renderOpenClaw(envelope, { kernelBaseUrl: nodeUrl(), mcpResourceUrl: getMcpResource() });
    verifyOpenClawNotifications(rendered, row.agentDid!);
    return rendered;
  }
  throw new ProvisionError(`harness '${row.harness}' is not yet implemented`, 501);
}

async function appendStep(id: string, steps: AgentProvisionStep[], step: AgentProvisionStep, patch: Record<string, unknown> = {}): Promise<AgentProvisionStep[]> {
  const nextSteps = [...steps, step];
  await db.update(agentProvisions).set({ steps: nextSteps, updatedAt: new Date(), ...patch }).where(eq(agentProvisions.id, id));
  return nextSteps;
}

async function recordMintFailure(id: string, steps: AgentProvisionStep[], error: unknown): Promise<AgentProvisionRow> {
  const message = error instanceof MintAgentIdentityError ? error.message : errorMessage(error);
  await appendStep(id, steps, { step: 'mint_identity', status: 'error', at: nowIso(), error: message }, { status: 'failed' });
  if (error instanceof MintAgentIdentityError && error.status === 409) {
    throw new ProvisionError('handle taken, add a suffix', 409);
  }
  return (await getProvision(id))!;
}

export async function getProvision(id: string): Promise<AgentProvisionRow | null> {
  const [row] = await db.select().from(agentProvisions).where(eq(agentProvisions.id, id)).limit(1);
  return row ?? null;
}

export async function listProvisions(servingDid: string): Promise<AgentProvisionRow[]> {
  return await db
    .select()
    .from(agentProvisions)
    .where(eq(agentProvisions.servingDid, servingDid))
    .orderBy(desc(agentProvisions.createdAt));
}
async function resolveProvisionHandle(input: Pick<CreateProvisionInput, 'servingDid' | 'handle'>): Promise<string> {
  const [owner] = await db.select({ handle: identities.handle }).from(identities)
    .where(eq(identities.id, input.servingDid)).limit(1);
  if (!owner) throw new ProvisionError('Serving identity not found', 404);
  const { handle = defaultAgentHandle(owner.handle) } = input;
  try {
    validateHandle(handle);
  } catch (error) {
    if (error instanceof MintAgentIdentityError) throw new ProvisionError(error.message, error.status);
    throw error;
  }
  const [taken] = await db.select({ id: identities.id }).from(identities).where(eq(identities.handle, handle)).limit(1);
  if (taken) throw new ProvisionError('handle taken, add a suffix', 409);
  return handle;
}

/** Third-party assignments require a live org administrator and a live human employee. */
async function provisionEmployee(input: CreateProvisionInput): Promise<string | null> {
  if (input.employeeDid !== undefined && (typeof input.employeeDid !== 'string'
    || !input.employeeDid.startsWith('did:') || input.employeeDid.length > 256
    || input.employeeDid !== input.employeeDid.trim())) {
    throw new ProvisionError('Invalid employeeDid', 400);
  }
  const [serving] = await db.select({ scope: identities.scope }).from(identities)
    .where(and(eq(identities.id, input.servingDid), isNull(identities.suspendedAt))).limit(1);
  if (!serving) throw new ProvisionError('Serving identity not found', 404);
  if (!['business', 'community', 'family'].includes(serving.scope)) {
    if (input.employeeDid !== undefined && input.employeeDid !== input.actorDid) {
      throw new ProvisionError('Employee assignment requires an organization', 400);
    }
    return null;
  }
  if (!input.actorDid || input.actorDid === input.servingDid) {
    throw new ProvisionError('Active human employee membership required', 403);
  }
  if (!await isActiveOrgEmployee(input.servingDid, input.actorDid)) {
    throw new ProvisionError('Active human employee membership required', 403);
  }
  const employeeDid = (input.employeeDid as string | undefined) ?? input.actorDid;
  if (!await isActiveOrgEmployee(input.servingDid, employeeDid)) {
    throw new ProvisionError('Active human employee membership required', 403);
  }
  if (employeeDid !== input.actorDid && !await isEmployeeProvisionAdmin(input.servingDid, input.actorDid)) {
    throw new ProvisionError('Only an organization owner or admin may assign another employee', 403);
  }
  return employeeDid;
}

async function provisionReplay(input: CreateProvisionInput, employeeDid: string | null) {
  if (!input.idempotencyKey) return null;
  const [existing] = await db.select().from(agentProvisions).where(and(
    eq(agentProvisions.delegatorDid, input.servingDid), eq(agentProvisions.idempotencyKey, input.idempotencyKey),
  )).limit(1);
  if (existing && employeeDid && existing.employeeDid !== employeeDid) {
    throw new ProvisionError('employee_acceptance_required', 400);
  }
  return existing ?? null;
}

function bindingStatusFor(employeeDid: string | null, actorDid?: string) {
  return employeeDid && employeeDid !== actorDid ? 'pending' : 'accepted';
}

function mintedIdentityPatch(agentDid: string, pending: boolean) {
  // A concurrent removal can already have suspended this pending provision.
  return pending ? { agentDid } : { agentDid, status: 'identity_minted' };
}

async function persistProvision(initial: typeof agentProvisions.$inferInsert, pending: boolean, actorDid?: string) {
  if (!pending) {
    await db.insert(agentProvisions).values(initial);
    return;
  }
  const { prepareBindingEvent } = await import('./agent-employee-binding');
  const audit = await prepareBindingEvent({
    id: initial.id, servingDid: initial.servingDid, employeeDid: initial.employeeDid ?? null,
    agentDid: null, bindingVersion: 1,
  }, actorDid!, 'pending');
  await db.transaction(async tx => {
    await tx.insert(agentProvisions).values(initial);
    await tx.insert(attestations).values(audit);
  });
}

/** Persist each pipeline step so partial provision failures remain legible. */
export async function createProvision(input: CreateProvisionInput): Promise<CreateProvisionResult> {
  validateHarness(input.harness);
  validatePlacement(input.placement);
  const workspace = provisionWorkspaceConfig(input.workspace, input.harness);
  const memoryEmbeddings = provisionMemoryConfig(input.memoryEmbeddings, input.harness);
  if (!input.name || typeof input.name !== 'string' || input.name.trim().length === 0) {
    throw new ProvisionError('name is required', 400);
  }
  const employeeDid = await provisionEmployee(input);
  const bindingStatus = bindingStatusFor(employeeDid, input.actorDid);
  const pendingAcceptance = bindingStatus === 'pending';

  const existing = await provisionReplay(input, employeeDid);
  if (existing) return { provision: existing };

  const { valid, invalid } = validateIntentScopes(input.scopes);
  if (invalid.length > 0) {
    throw new ProvisionError(`Unknown grant capabilities requested (not in @imajin/auth's GRANT_SCOPE_REGISTRY): ${invalid.join(', ')}`, 400);
  }

  const id = generateId('prov');
  const handle = await resolveProvisionHandle(input);
  const model = provisionModel(input, workspace, memoryEmbeddings);

  const initial: typeof agentProvisions.$inferInsert = {
    id,
    servingDid: input.servingDid,
    employeeDid,
    bindingStatus,
    bindingVersion: 1,
    provisionerDid: input.actorDid ?? null,
    delegatorDid: input.servingDid,
    handle,
    displayName: input.name.trim().slice(0, 100),
    harness: input.harness,
    placement: input.placement,
    model,
    scopes: valid,
    status: 'pending',
    steps: [],
    idempotencyKey: input.idempotencyKey ?? null,
  };
  await persistProvision(initial, pendingAcceptance, input.actorDid);

  let steps: AgentProvisionStep[] = [];
  let localKeypair: MintAgentIdentityResult['keypair'] | undefined;
  // Even a partial failure must hand a successfully minted local identity's
  // key to its owner now: reads and idempotent retries cannot recover it.
  const result = async (): Promise<CreateProvisionResult> => provisionResult((await getProvision(id))!, localKeypair);

  // Step 1: identity mint.
  let agentDid: string;
  try {
    const agent = await mintAgentIdentity({ handle, displayName: input.name, actingDid: input.servingDid, provisionId: id,
      ...(pendingAcceptance ? { pendingAcceptance: true } : {}) });
    agentDid = agent.did;
    if (input.placement === 'local') localKeypair = agent.keypair;
    steps = await appendStep(id, steps, { step: 'mint_identity', status: 'ok', at: nowIso() }, mintedIdentityPatch(agentDid, pendingAcceptance));
  } catch (err) {
    return provisionResult(await recordMintFailure(id, steps, err), localKeypair);
  }

  if (pendingAcceptance) return result();

  // Step 2: issue minimal grants (skipped, not failed, when zero scopes were requested).
  let grantId: string | undefined;
  try {
    if (valid.length > 0) {
      const result = await issueGrant({ delegatorDid: input.servingDid, actorDid: input.actorDid, agentDid, capabilities: valid, audience: { type: 'all' } });
      if ('error' in result) throw new Error(result.error);
      grantId = result.grant.grantId;
      steps = await appendStep(id, steps, { step: 'issue_grants', status: 'ok', at: nowIso() }, { grantId, status: 'grants_issued' });
    } else {
      steps = await appendStep(id, steps, { step: 'issue_grants', status: 'ok', at: nowIso(), error: 'no scopes requested — skipped' }, { status: 'grants_issued' });
    }
  } catch (err) {
    await appendStep(id, steps, { step: 'issue_grants', status: 'error', at: nowIso(), error: errorMessage(err) }, { status: 'failed' });
    return result();
  }

  // Step 3: render the envelope.
  let finalStatus: string;
  try {
    const row = (await getProvision(id))!;
    steps = await prepareWakeForRow(row, steps);
    const rendered = await renderEnvelopeForRow(row);
    const manifest: AgentProvisionEnvelopeManifest = {
      files: rendered.files.map((f) => ({ relativePath: f.relativePath })),
      manualSteps: [...rendered.manualSteps],
    };
    finalStatus = input.placement === 'hosted' ? 'awaiting_boot' : 'envelope_rendered';
    steps = await appendStep(id, steps, { step: 'render_envelope', status: 'ok', at: nowIso() }, { envelopeManifest: manifest, status: finalStatus });
  } catch (err) {
    await appendStep(id, steps, { step: 'render_envelope', status: 'error', at: nowIso(), error: errorMessage(err) }, { status: 'failed' });
    return result();
  }

  publish('agent.provisioned', {
    issuer: input.servingDid,
    subject: agentDid,
    scope: 'auth',
    payload: { provisionId: id, agentDid, servingDid: input.servingDid, employeeDid, harness: input.harness, placement: input.placement, status: finalStatus },
  }).catch((err: unknown) => log.error({ err: String(err) }, '[agent-provisioner] bus publish failed (non-fatal)'));

  return result();
}

/** Consent is already committed. Rendering/custody failures stay visible and never erase the acceptance. */
export async function prepareAcceptedProvision(id: string) {
  const row = await getProvision(id);
  if (row?.bindingStatus !== 'accepted' || row.revokedAt) return { prepared: false };
  let steps = row.steps;
  try {
    steps = await prepareWakeForRow(row, steps);
    const rendered = await renderEnvelopeForRow(row);
    const envelopeManifest = {
      files: rendered.files.map(file => ({ relativePath: file.relativePath })),
      manualSteps: [...rendered.manualSteps],
    };
    await db.update(agentProvisions).set({ envelopeManifest, updatedAt: new Date(),
      steps: [...steps, { step: 'render_envelope', status: 'ok', at: nowIso() }],
    }).where(and(eq(agentProvisions.id, id), eq(agentProvisions.bindingVersion, row.bindingVersion),
      eq(agentProvisions.bindingStatus, 'accepted'), isNull(agentProvisions.revokedAt)));
    return { prepared: true };
  } catch {
    await db.update(agentProvisions).set({ status: 'failed', updatedAt: new Date(),
      steps: [...steps, { step: 'render_envelope', status: 'error', at: nowIso(), error: 'Runtime preparation unavailable; retry from the agent page' }],
    }).where(and(eq(agentProvisions.id, id), eq(agentProvisions.bindingVersion, row.bindingVersion),
      eq(agentProvisions.bindingStatus, 'accepted'), isNull(agentProvisions.revokedAt)));
    return { prepared: false };
  }
}

/** Revoke a provision: revokes its issued grant (if any) and marks the row 'revoked' — revocation is first-class, never a silent DB delete. */
export async function revokeProvision(id: string, requestedBy: string, actorDid?: string): Promise<{ revoked: boolean } | { error: string; status: number }> {
  const row = await getProvision(id);
  if (!row) return { error: 'Provision not found', status: 404 };
  if (row.servingDid !== requestedBy) {
    return { error: 'Only the owning DID may revoke this provision', status: 403 };
  }
  if (row.agentDid) {
    await revokeAgent(row.agentDid, requestedBy, actorDid);
    return { revoked: true };
  }
  if (row.status === 'revoked') {
    return { revoked: true };
  }

  if (row.grantId) {
    const result = await revokeGrant({ grantId: row.grantId, requestedBy, actorDid });
    if ('error' in result) {
      log.error({ err: result.error, provisionId: id, grantId: row.grantId }, '[agent-provisioner] grant revoke failed during provision revoke');
    }
  }

  await db
    .update(agentProvisions)
    .set({ status: 'revoked', revokedAt: new Date(), updatedAt: new Date() })
    .where(eq(agentProvisions.id, id));

  return { revoked: true };
}

/** Runner boot-status callback (#1933 deliverable 2, hosted placement). */
export async function recordBootStatus(id: string, status: 'booted' | 'failed', detail?: string): Promise<AgentProvisionRow | null> {
  const row = await getProvision(id);
  if (!row) return null;
  if (row.revokedAt || (row.bindingStatus && row.bindingStatus !== 'accepted')) {
    throw new ProvisionError('Provision is not active', 409);
  }
  const steps = [...row.steps, { step: 'boot', status: status === 'booted' ? 'ok' as const : 'error' as const, at: nowIso(), error: detail }];
  await db.update(agentProvisions).set({ status, steps, updatedAt: new Date() }).where(and(
    eq(agentProvisions.id, id), isNull(agentProvisions.revokedAt),
    ...(row.bindingStatus ? [eq(agentProvisions.bindingStatus, 'accepted'), eq(agentProvisions.bindingVersion, row.bindingVersion)] : []),
  ));
  return getProvision(id);
}
