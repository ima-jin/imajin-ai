import { resolveActingDid } from '@imajin/auth';
import { validateSteps } from '../../../../../deploy/owner-box/install-contract.mjs';
import { BoxProvisioningCard } from '@/app/jin/box-provisioning-card';
import type { CardFix, CardKind, CardRequirement } from './contract';

export type TemplateStep = ReturnType<typeof validateSteps>[number];
export interface BoxInstance {
  instanceId: string; ownerDid: string; agentDid: string; name: string;
  template: string; target: string; harness: string; state: string;
}
/** Only the server source adapter may supply these already-verified receipts. */
export interface BoxObservation {
  type: string; receivedAt: number;
  payload: {
    template: string; requestId?: string; runId?: string; generation?: number;
    step?: string; status?: string; at?: string; steps?: TemplateStep[];
  };
}
export interface BoxSnapshot {
  instance: BoxInstance;
  claim: 'unclaimed' | 'approved' | 'claimed';
  observations: BoxObservation[];
  ownerSshReachable?: boolean;
}
export interface OwnerBoxState extends BoxSnapshot { now: number }
export interface BoxRow {
  id: string; label: string; status: 'Ready' | 'Pending' | 'Step';
  fix?: CardFix; detail?: string;
}
export interface BoxCardView {
  instance: BoxInstance; claim: BoxSnapshot['claim']; rows: BoxRow[];
  checkedAt: number;
}
export class BoxCardError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

function current(state: OwnerBoxState) {
  const requests = state.observations.filter(row => row.type === 'instance.install.requested')
    .sort((a, b) => Number(b.payload.generation) - Number(a.payload.generation));
  const template = requests[0]?.payload.template ?? state.instance.template;
  const requestId = requests[0]?.payload.requestId ?? 'initial';
  const matching = state.observations.filter(row => row.type === 'instance.install.step'
    && row.payload.template === template && row.payload.requestId === requestId
    && Number.isFinite(row.receivedAt) && row.receivedAt <= state.now);
  const starts = matching.filter(row => ['fetch', 'tailnet-join'].includes(row.payload.step ?? '')
    && row.payload.status === 'started');
  const newest = Math.max(...starts.map(row => row.receivedAt));
  const runs = new Set(starts.filter(row => row.receivedAt === newest).map(row => row.payload.runId));
  // An ambiguous start cannot select a previous successful run.
  const runId = runs.size === 1 ? [...runs][0] : undefined;
  const run = runId ? matching.filter(row => row.payload.runId === runId) : [];
  const declaration = run.find(row => row.payload.step === 'fetch' && row.payload.status === 'ok' && row.payload.steps);
  const steps = declaration ? validateSteps({ version: 1, steps: declaration.payload.steps }) : [];
  return { run, steps };
}

function checkMet(state: OwnerBoxState, run: BoxObservation[], check: TemplateStep['check']) {
  if (!check || state.claim !== 'claimed' || state.instance.state === 'stopped'
    || run.some(row => row.payload.status === 'failed'
      && !['ssh-reachable', 'tailnet-join'].includes(row.payload.step ?? ''))) return false;
  const step = check.kind === 'owner-tailnet-ssh' ? 'ssh-reachable' : check.step;
  const latest = run.filter(row => row.payload.step === step)
    .sort((a, b) => b.receivedAt - a.receivedAt
      || Number(b.payload.status === 'ok') - Number(a.payload.status === 'ok'));
  const observation = latest[0];
  // Access outcomes are already authenticated lifecycle events, not locally
  // reconstructed key/ACL checks. The provider can invalidate historical success.
  if (check.kind === 'owner-tailnet-ssh') {
    return observation?.payload.status === 'ok' && state.ownerSshReachable === true;
  }
  const at = Date.parse(observation?.payload.at ?? '');
  return observation?.payload.status === 'ok' && Number.isFinite(at)
    && at <= state.now && state.now - at <= check.maxAgeSeconds * 1000;
}

function genericRows(state: OwnerBoxState, run: BoxObservation[]): BoxRow[] {
  const id = encodeURIComponent(state.instance.instanceId);
  const claimed = state.claim === 'claimed';
  return [
    { id: 'box:claim', label: 'Claim this owner box', status: claimed ? 'Ready' : 'Pending',
      fix: state.claim === 'unclaimed' ? { who: 'owner', href: `#box-claim-${id}` }
        : { who: 'kernel', action: 'owner-box.await-exchange' },
      detail: state.claim === 'approved' ? 'Approved; waiting for the box-encrypted exchange.' : undefined },
    { id: 'box:install', label: 'Install selected template',
      status: claimed && run.some(row => row.payload.step === 'install' && row.payload.status === 'deployed') ? 'Ready' : 'Pending',
      fix: { who: 'kernel', action: 'instance.redeploy' } },
    { id: 'box:access', label: 'Owner access',
      status: ['ssh-keys', 'tailnet-join', 'ssh-reachable'].every(step =>
        run.findLast(row => row.payload.step === step)?.payload.status === 'ok')
        && checkMet(state, run, { kind: 'owner-tailnet-ssh', maxAgeSeconds: 150 }) ? 'Ready' : 'Pending',
      fix: { who: 'kernel', action: 'owner-box.access.pending' },
      detail: 'Access readiness is shown by the template-declared checks and signed access events.' },
  ];
}

function templateRow(state: OwnerBoxState, run: BoxObservation[], step: TemplateStep): BoxRow {
  let status: BoxRow['status'] = 'Step';
  if (step.check) status = checkMet(state, run, step.check) ? 'Ready' : 'Pending';
  return {
    id: `template:${step.name}`, label: step.label ?? step.name,
    status,
    fix: step.fix && step.who ? { ...step.fix, who: step.who } : undefined,
    detail: step.check ? undefined : 'Plain template step; no live check declared.',
  };
}

function rows(state: OwnerBoxState): BoxRow[] {
  const { run, steps } = current(state);
  return [...genericRows(state, run), ...steps.map(step => templateRow(state, run, step))];
}

export function ownerBoxView(state: OwnerBoxState): BoxCardView {
  return { instance: state.instance, claim: state.claim, rows: rows(state), checkedAt: state.now };
}

/** A view, never an installer or a stored workflow-progress table. */
export function createOwnerBoxCard(
  read: (ownerDid: string, id: string) => Promise<BoxSnapshot>,
  clock: () => number = Date.now,
): CardKind<OwnerBoxState> {
  return {
    description: {
      kind: 'staff-jin-box', label: 'Owner-box provisioning',
      description: 'Live owner-box requirements from signed template declarations and observations.',
      intents: ['provision my Jin box', 'check my Jin box'],
      objectId: 'An owner-box OpenClaw instance ID, visible only to its verified owning business owner/admin.',
    },
    async resolve(id, viewer) {
      if (!viewer) throw new BoxCardError('Authentication required', 401);
      if (viewer.subtype !== 'human' || viewer.actingFor
        || (viewer.actingAs && !['owner', 'admin'].includes(viewer.actingAsRole ?? ''))) {
        throw new BoxCardError('Human owner/admin context required', 403);
      }
      if (!/^inst_[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new BoxCardError('Invalid instance ID', 400);
      const ownerDid = resolveActingDid(viewer);
      const data = await read(ownerDid, id);
      const instance = data.instance;
      if (instance.ownerDid !== ownerDid || instance.instanceId !== id || instance.target !== 'owner-box'
        || instance.harness !== 'openclaw' || instance.state === 'destroyed') throw new BoxCardError('Box not found', 404);
      return { ...data, now: clock() };
    },
    requirements(state) {
      // The registry contract requires a declared fix. Partial metadata still
      // renders with its live result, but never invents a fix or a met state.
      return rows(state).filter(row => row.status !== 'Step' && row.fix).map(row => ({
        id: row.id, label: row.label, met: row.status === 'Ready', fix: row.fix!,
      }));
    },
    render(state, _requirements: readonly CardRequirement[]) {
      return <BoxProvisioningCard card={ownerBoxView(state)} />;
    },
  };
}
