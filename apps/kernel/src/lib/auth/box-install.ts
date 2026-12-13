import { and, eq } from 'drizzle-orm';
import { canonicalize, crypto } from '@imajin/auth';
import { generateEnvelope, renderOpenClaw } from '@imajin/claw-envelope';
import { db, attestations, identities } from '@/src/db';
import { getNodeSigningIdentity } from '@/src/lib/vault/sealing';
import { prepareMechanicalAttestation } from './emit-mechanical-attestation';
import { claimObject, claimString, INSTANCE_ID, requireClaimedInstance } from './box-claims';
import { InstanceError } from './instance-registry';
import { installMessage, parseTemplate, validateSteps } from '../../../../../deploy/owner-box/install-contract.mjs';
import { latestTailnetConfig, tailnetHistory } from './box-tailnet-history';
import { boxAccessKeys } from './box-access-keys';
import { ACCESS_STEPS, validateAccessObservation } from '../../../../../deploy/owner-box/access-contract.mjs';
import { projectTailnetReadiness } from './box-tailnet-observation';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
const CONTEXT = 'agent.instance.install';
const TYPES = ['instance.install.requested', 'instance.install.step'] as const;
type InstallInput = {
  instanceId: string; template: string; requestId: string; runId: string;
  step: string; status: string; at: string; nonce: string; signature: string;
  steps?: ReturnType<typeof validateSteps>;
  observation?: ReturnType<typeof validateAccessObservation>;
};

function pinnedTemplate(value: unknown): string {
  try { parseTemplate(value); return value as string; }
  catch { throw new InstanceError('Template must use a full commit SHA', 400); }
}

/** Stored install records are node-signed, with the original box proof retained. */
async function history(tx: Transaction | typeof db, instanceId: string) {
  const rows = await tx.select().from(attestations).where(and(
    eq(attestations.contextType, CONTEXT), eq(attestations.contextId, instanceId),
  ));
  const node = getNodeSigningIdentity();
  for (const row of rows) {
    if (!TYPES.includes(row.type as typeof TYPES[number]) || row.issuerDid !== node.senderDid
      || !crypto.verifySync(row.signature, canonicalize({
        subject_did: row.subjectDid, type: row.type, context_id: row.contextId,
        context_type: row.contextType, payload: row.payload, issued_at: row.issuedAt.getTime(),
      }), node.senderPubkey)) throw new Error('Invalid install history');
  }
  return rows.map(row => ({ ...row, payload: row.payload as Record<string, unknown> }));
}

export async function installHistory(instanceId: string) {
  return history(db, instanceId);
}

function selection(rows: Awaited<ReturnType<typeof history>>, template: string) {
  const requests = rows.filter(row => row.type === 'instance.install.requested');
  requests.sort((a, b) => Number(a.payload!.generation) - Number(b.payload!.generation));
  const latest = requests.at(-1);
  return { template: latest ? String(latest.payload!.template) : template, requestId: latest?.id ?? 'initial' };
}

export function requestInstall(ownerDid: string, actorDid: string, instanceId: string, raw: unknown) {
  const input = claimObject(raw, ['template']);
  return db.transaction(async tx => {
    const instance = await requireClaimedInstance(tx, instanceId, ownerDid);
    const rows = await history(tx, instanceId);
    const current = selection(rows, instance.template);
    const template = pinnedTemplate(input.template ?? current.template);
    // A redeploy may advance the ref, never silently switch the trusted code source.
    const before = instance.template.split(/[@:]/);
    const after = parseTemplate(template);
    if (before[0] !== after.repo || before[2] !== after.path) throw new InstanceError('Template source cannot change', 400);
    const signer = getNodeSigningIdentity();
    const row = await prepareMechanicalAttestation({
      subjectDid: instance.agentDid, type: 'instance.install.requested', contextId: instanceId,
      contextType: CONTEXT, payload: { instanceId, ownerDid, actorDid, template,
        generation: rows.filter(item => item.type === 'instance.install.requested').length + 1 },
    }, undefined, { issuerDid: signer.senderDid, privateKey: signer.privateKeyHex });
    await tx.insert(attestations).values(row);
    return { requestId: row.id, template };
  });
}

function parseInput(raw: unknown, instanceId: string): InstallInput {
  const input = claimObject(raw, ['instanceId', 'template', 'requestId', 'runId', 'step', 'status', 'at', 'nonce', 'signature', 'steps', 'observation']);
  claimString(input.instanceId, INSTANCE_ID);
  if (input.instanceId !== instanceId) throw new InstanceError('Foreign instance', 403);
  for (const field of ['template', 'requestId', 'runId', 'step', 'status', 'at', 'nonce', 'signature']) {
    if (typeof input[field] !== 'string' || (input[field] as string).length > 512) throw new InstanceError('Invalid install fields', 400);
  }
  claimString(input.requestId, /^(initial|att_[a-zA-Z0-9]+)$/);
  claimString(input.runId, /^[a-f0-9]{32}$/);
  claimString(input.nonce, /^[a-f0-9]{32}$/);
  claimString(input.step, /^[a-z][a-z0-9-]{0,63}$/);
  claimString(input.signature, /^[a-f0-9]{128}$/);
  if (!['poll', 'started', 'ok', 'failed', 'deployed'].includes(input.status as string)) throw new InstanceError('Invalid install status', 400);
  if (Object.hasOwn(input, 'steps')) {
    if (input.step !== 'fetch' || input.status !== 'ok') throw new InstanceError('Steps require fetch ok', 400);
    try { input.steps = validateSteps({ version: 1, steps: input.steps }); }
    catch { throw new InstanceError('Invalid install step declaration', 400); }
  }
  if (Object.hasOwn(input, 'observation')) {
    if (Object.hasOwn(input, 'steps')) throw new InstanceError('Observation cannot declare steps', 400);
    try { input.observation = validateAccessObservation(input.step, input.status, input.observation); }
    catch { throw new InstanceError('Invalid access observation', 400); }
  }
  return input as InstallInput;
}

type HasStep = (step: string, status: string) => boolean;

function canStartStep(step: string, has: HasStep, empty: boolean) {
  switch (step) {
    case 'tailnet-join': return empty;
    case 'fetch': return !has('tailnet-join', 'failed');
    case 'render': return has('fetch', 'ok');
    case 'ssh-reachable': return has('tailnet-join', 'ok') || has('tailnet-join', 'failed');
    default: return has('render', 'ok');
  }
}

function validateAccessProof(input: InstallInput, readiness: ReturnType<typeof projectTailnetReadiness>) {
  if (input.step === 'ssh-reachable' && input.status === 'ok' && readiness.check?.status !== 'passed') {
    throw new InstanceError('Owner SSH confirmation required', 409);
  }
  const value = input.observation;
  if (!value) return;
  const tag = 'tag' in value ? value.tag : undefined;
  const ruleTag = 'rule' in value ? value.rule?.dst[0] : undefined;
  if ((tag || ruleTag) && (tag || ruleTag) !== readiness.config?.tag) {
    throw new InstanceError('Foreign access tag', 409);
  }
}

function validateProgress(rows: Awaited<ReturnType<typeof history>>, input: InstallInput, tailnetConfigured: boolean) {
  const run = rows.filter(row => row.type === 'instance.install.step'
    && row.payload.runId === input.runId).map(row => row.payload as unknown as InstallInput);
  if (run.some(item => item.template !== input.template || item.requestId !== input.requestId)) {
    throw new InstanceError('Install run selection changed', 409);
  }
  const has = (step: string, status: string) => run.some(item => item.step === step && item.status === status);
  const declared = run.find(item => item.steps)?.steps;
  if (declared && !['fetch', 'render', 'install', ...ACCESS_STEPS].includes(input.step)
    && !declared.some(step => step.name === input.step)) throw new InstanceError('Undeclared install step', 409);
  const pending = run.filter(item => item.status === 'started' && !has(item.step, 'ok') && !has(item.step, 'failed'));
  if (run.some(item => (item.status === 'failed' && !['tailnet-join', 'ssh-reachable'].includes(item.step))
    || item.status === 'deployed')) {
    throw new InstanceError('Install run already ended', 409);
  }
  if (input.status === 'started' && (has(input.step, 'started') || pending.length > 0
    || !canStartStep(input.step, has, run.length === 0))) {
    throw new InstanceError('Invalid step order', 409);
  }
  if (input.status === 'ok' && (!has(input.step, 'started') || has(input.step, 'ok') || has(input.step, 'failed'))) {
    throw new InstanceError('Step was not pending', 409);
  }
  if (input.status === 'failed' && (!has(input.step, 'started') || has(input.step, 'ok') || has(input.step, 'failed'))) {
    throw new InstanceError('Step was not pending', 409);
  }
  const accessComplete = !tailnetConfigured || (has('tailnet-join', 'ok')
    && (has('ssh-reachable', 'ok') || has('ssh-reachable', 'failed')));
  if (input.status === 'deployed' && (input.step !== 'install' || pending.length > 0
    || !has('fetch', 'ok') || !has('render', 'ok') || !has('ssh-keys', 'ok')
    || !accessComplete
    || declared?.some(step => !has(step.name, 'ok'))
    || !run.some(item => !['fetch', 'render', ...ACCESS_STEPS].includes(item.step) && item.status === 'ok'))) {
    throw new InstanceError('Install is incomplete', 409);
  }
}

/** Possession proof is verified against the recorded agent, never a caller key. */
export function boxInstall(instanceId: string, raw: unknown, kernelOrigin: string) {
  const input = parseInput(raw, instanceId);
  return db.transaction(async tx => {
    const instance = await requireClaimedInstance(tx, instanceId);
    const [agent] = await tx.select().from(identities).where(eq(identities.id, instance.agentDid)).for('share');
    if (!agent || agent.suspendedAt || !crypto.verifySync(input.signature, installMessage(input), agent.publicKey)) {
      throw new InstanceError('Invalid agent signature', 403);
    }
    const rows = await history(tx, instanceId);
    const current = selection(rows, instance.template);
    const existing = rows.find(row => row.id === `binst_${input.nonce}`);
    if (existing) {
      if (canonicalize(existing.payload) !== canonicalize(input)) throw new InstanceError('Install replay conflict', 409);
      return { accepted: true };
    }
    if (!Number.isFinite(Date.parse(input.at)) || Math.abs(Date.now() - Date.parse(input.at)) > 60_000) {
      throw new InstanceError('Stale install proof', 400);
    }
    if (input.status === 'poll') {
      const envelope = generateEnvelope({
        agentDid: instance.agentDid, ownerDid: instance.ownerDid, handle: instance.handle,
        intent: { scopes: [], busRoutes: [{ eventType: 'chat.message.received', description: 'Imajin chat' }],
          brain: { placement: 'hosted', provider: 'anthropic:claude', via: 'kernel-passthrough' },
          purpose: `Agent serving ${instance.ownerDid}` },
      });
      const tailnet = latestTailnetConfig(await tailnetHistory(tx, instanceId));
      return { ...current, ...(tailnet ? { tailnet } : {}), instanceId, agentDid: instance.agentDid, publicKey: agent.publicKey, ownerDid: instance.ownerDid,
        sshPublicKeys: await boxAccessKeys(instance.ownerDid, instance.agentDid, tx),
        harness: instance.harness, files: renderOpenClaw(envelope, { kernelBaseUrl: kernelOrigin }).files };
    }
    if (input.template !== current.template || input.requestId !== current.requestId) {
      throw new InstanceError('Install selection changed', 409);
    }
    const readiness = projectTailnetReadiness(await tailnetHistory(tx, instanceId));
    validateProgress(rows, input, readiness.configured);
    validateAccessProof(input, readiness);
    const signer = getNodeSigningIdentity();
    const row = await prepareMechanicalAttestation({
      subjectDid: instance.agentDid, type: 'instance.install.step', contextId: instanceId,
      contextType: CONTEXT, payload: { ...input },
    }, `binst_${input.nonce}`, { issuerDid: signer.senderDid, privateKey: signer.privateKeyHex });
    await tx.insert(attestations).values(row);
    return { accepted: true };
  });
}
