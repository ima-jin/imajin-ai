import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { db, agentProvisions, attestations, identities, type AgentProvisionRow } from '@/src/db';
import { prepareMechanicalAttestation } from './emit-mechanical-attestation';
import { isActiveOrgEmployee, isEmployeeProvisionAdmin } from './agent-employee';
import { AgentLifecycleError } from './agent-lifecycle-error';
import { issueGrant } from './grants';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export interface BindingActor { id: string; effectiveDid: string }
export interface BindingDecision {
  action: 'accept' | 'decline' | 'revoke' | 'rebind';
  version: number;
  employeeDid?: string;
}

export function parseBindingDecision(raw: unknown): BindingDecision {
  const fail = () => { throw new AgentLifecycleError('Provide action, positive integer version, and employeeDid only for rebind', 400); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail();
  const input = raw as Record<string, unknown>;
  if (Object.keys(input).some(key => !['action', 'version', 'employeeDid'].includes(key))
    || !['accept', 'decline', 'revoke', 'rebind'].includes(String(input.action))
    || !Number.isSafeInteger(input.version) || Number(input.version) < 1) return fail();
  if (input.action === 'rebind') {
    if (typeof input.employeeDid !== 'string' || !input.employeeDid.startsWith('did:')
      || input.employeeDid.length > 256 || input.employeeDid !== input.employeeDid.trim()) return fail();
  } else if (input.employeeDid !== undefined) return fail();
  return input as unknown as BindingDecision;
}

/** Node-witnessed employee consent: actor, org, agent and assignment version are signed together. */
export function prepareBindingEvent(
  row: Pick<AgentProvisionRow, 'id' | 'servingDid' | 'employeeDid' | 'agentDid' | 'bindingVersion'>,
  actorDid: string, action: string, extra: Record<string, unknown> = {},
) {
  return prepareMechanicalAttestation({
    type: 'agent.employee.binding', subjectDid: row.employeeDid!, contextId: row.id,
    contextType: 'agent.employee.binding',
    payload: { provisionId: row.id, orgDid: row.servingDid, employeeDid: row.employeeDid,
      agentDid: row.agentDid, version: row.bindingVersion, actorDid, action, ...extra },
  });
}

/** Bound-person projection, deliberately independent of the selected org context. */
export async function listEmployeeAgents(employeeDid: string) {
  return db.select({
    id: agentProvisions.id, agentDid: agentProvisions.agentDid, handle: agentProvisions.handle,
    orgDid: agentProvisions.servingDid, orgName: identities.name, orgHandle: identities.handle,
    status: agentProvisions.status, bindingStatus: agentProvisions.bindingStatus,
    version: agentProvisions.bindingVersion,
  }).from(agentProvisions).innerJoin(identities, eq(identities.id, agentProvisions.servingDid))
    .where(eq(agentProvisions.employeeDid, employeeDid)).orderBy(desc(agentProvisions.createdAt));
}

async function lockBinding(tx: Transaction, id: string) {
  const [snapshot] = await tx.select().from(agentProvisions).where(eq(agentProvisions.id, id)).limit(1);
  if (!snapshot) throw new AgentLifecycleError('Provision not found', 404);
  // Canonical membership removal and acceptance serialize on the org.
  const [org] = await tx.select().from(identities).where(eq(identities.id, snapshot.servingDid)).for('update');
  const [row] = await tx.select().from(agentProvisions).where(eq(agentProvisions.id, id)).limit(1).for('update');
  if (!org || !['business', 'community', 'family'].includes(org.scope) || org.suspendedAt || !row.employeeDid) {
    throw new AgentLifecycleError('Active organization binding required', 403);
  }
  return row;
}

async function acceptBinding(tx: Transaction, row: AgentProvisionRow) {
  if (!row.agentDid) throw new AgentLifecycleError('Agent identity is not ready', 409);
  // Lock the employee against concurrent account suspension as well.
  await tx.select({ id: identities.id }).from(identities)
    .where(eq(identities.id, row.employeeDid!)).for('update');
  if (!await isActiveOrgEmployee(row.servingDid, row.employeeDid!, tx)) {
    throw new AgentLifecycleError('Active human employee membership required', 403);
  }
  let grantId = row.grantId;
  if (!grantId && row.scopes.length) {
    if (!row.provisionerDid || !await isEmployeeProvisionAdmin(row.servingDid, row.provisionerDid, tx)) {
      throw new AgentLifecycleError('Provisioning admin is no longer authorized; ask an admin to rebind', 403);
    }
    const issued = await issueGrant({
      delegatorDid: row.servingDid, actorDid: row.provisionerDid, agentDid: row.agentDid,
      capabilities: row.scopes, audience: { type: 'all' },
    }, tx);
    if ('error' in issued) throw new AgentLifecycleError(issued.error, issued.status);
    grantId = issued.grant.grantId;
  }
  await tx.update(identities).set({ suspendedAt: null, updatedAt: new Date() }).where(eq(identities.id, row.agentDid));
  return { bindingStatus: 'accepted', status: row.placement === 'hosted' ? 'awaiting_boot' : 'envelope_rendered', grantId };
}

async function authorizeDecision(tx: Transaction, row: AgentProvisionRow, actor: BindingActor, input: BindingDecision) {
    if (input.action === 'rebind') {
      if (actor.effectiveDid !== row.servingDid || !await isEmployeeProvisionAdmin(row.servingDid, actor.id, tx)) {
        throw new AgentLifecycleError('Act as an organization owner or admin to rebind', 403);
      }
    } else if (row.employeeDid !== actor.id) {
      throw new AgentLifecycleError('Only the bound employee may decide this binding', 403);
    }
    if (row.bindingVersion !== input.version) throw new AgentLifecycleError('Assignment changed; refresh before deciding', 409);
    if (row.revokedAt || row.status === 'revoked') throw new AgentLifecycleError('Provision revoked', 409);
    if (['accept', 'decline'].includes(input.action) && row.bindingStatus !== 'pending') {
      throw new AgentLifecycleError('Binding is not pending', 409);
    }
    if (input.action === 'revoke' && row.bindingStatus !== 'accepted') {
      throw new AgentLifecycleError('Only an accepted binding may be revoked', 409);
    }
}

async function bindingPatch(
  tx: Transaction, row: AgentProvisionRow, actor: BindingActor, input: BindingDecision,
): Promise<Partial<typeof agentProvisions.$inferInsert>> {
    if (input.action === 'accept') return acceptBinding(tx, row);
    if (input.action === 'rebind') {
      if (!await isActiveOrgEmployee(row.servingDid, input.employeeDid!, tx)) {
        throw new AgentLifecycleError('Active human employee membership required', 403);
      }
      return { employeeDid: input.employeeDid, bindingStatus: 'pending',
        bindingVersion: row.bindingVersion + 1, provisionerDid: actor.id, status: 'pending' };
    }
    return { bindingStatus: input.action === 'decline' ? 'declined' : 'revoked',
        status: input.action === 'decline' ? 'revoked' : 'suspended',
        ...(input.action === 'decline' ? { revokedAt: new Date() } : {}) };
}

export function decideEmployeeBinding(id: string, actor: BindingActor, input: BindingDecision) {
  return db.transaction(async tx => {
    const row = await lockBinding(tx, id);
    await authorizeDecision(tx, row, actor, input);
    const patch = await bindingPatch(tx, row, actor, input);
    const audit = await prepareBindingEvent(row, actor.id, input.action, {
      ...(input.action === 'rebind' ? { nextEmployeeDid: input.employeeDid, nextVersion: row.bindingVersion + 1 } : {}),
    });
    if (input.action !== 'accept' && row.agentDid) {
      await tx.update(identities).set({ suspendedAt: new Date(), updatedAt: new Date() })
        .where(eq(identities.id, row.agentDid));
    }
    await tx.update(agentProvisions).set({ ...patch, updatedAt: new Date() }).where(eq(agentProvisions.id, id));
    await tx.insert(attestations).values(audit);
    return { ok: true, attestationId: audit.id };
  });
}

/** Shared with canonical member removal and account suspension; never releases the handle or deletes history. */
export async function suspendEmployeeAgents(
  tx: Transaction, employeeDid: string, actorDid: string, orgDid?: string,
) {
  const rows = await tx.select().from(agentProvisions).where(and(
    eq(agentProvisions.employeeDid, employeeDid), isNull(agentProvisions.revokedAt),
    inArray(agentProvisions.bindingStatus, ['pending', 'accepted']),
    ...(orgDid ? [eq(agentProvisions.servingDid, orgDid)] : []),
  )).for('update');
  for (const row of rows) {
    const audit = await prepareBindingEvent(row, actorDid, 'suspend', {
      reason: orgDid ? 'membership_removed' : 'employee_suspended',
    });
    await tx.update(agentProvisions).set({ bindingStatus: 'suspended', status: 'suspended', updatedAt: new Date() })
      .where(eq(agentProvisions.id, row.id));
    if (row.agentDid) await tx.update(identities).set({ suspendedAt: new Date(), updatedAt: new Date() })
      .where(eq(identities.id, row.agentDid));
    await tx.insert(attestations).values(audit);
  }
}
