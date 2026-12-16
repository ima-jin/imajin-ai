/**
 * Operator-executed provisioner runner (imajin-ai#1933 deliverable 2;
 * `harness: 'openclaw'` support added imajin-ai#2186).
 *
 * Consumes a kernel provision record (`GET /auth/api/agents/provision/:id`),
 * re-renders its envelope locally via `@imajin/claw-envelope` (the same pure
 * generator/renderer the kernel used — deterministic from the provision's
 * own non-secret fields, so no secret ever needs to cross this boundary),
 * materializes the files under `deploy/<harness>/rendered/<handle>/`, and for
 * `placement: 'hosted'` (non-dry-run only) runs the `deploy/<harness>`
 * compose stack, then reports boot status back via the kernel's shared-
 * secret callback route. `placement: 'local'` (both harnesses) stops after
 * rendering — for `openclaw` that means "download the bundle, then run
 * `openclaw install`/`openclaw gateway start` yourself" (see
 * `packages/claw-envelope/src/renderers/openclaw.ts`'s `SETUP.md` output),
 * never a compose invocation.
 *
 * v0 scope (imajin-ai#1933): this is an OPERATOR-executed script. Nothing in
 * this package's tests or CI ever shells out to `docker` or writes real
 * files — `dryRun: true` (the default for `--dry-run`) short-circuits every
 * side effect and only reports the plan.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  generateEnvelope,
  renderNanoClaw,
  renderOpenClaw,
  type ContextEnvelopeInput,
  type BrainVia,
  type MemoryEmbeddingChoice,
  type RenderedTree,
  type DelegationGrantRef,
  type StaffWorkspaceConfig,
  assertNoTemplateTokens,
  verifyOpenClawNotifications,
} from '@imajin/claw-envelope';
import { applyWorkspace, isWorkspaceFile, workspaceManifest } from './workspace';

export type ProvisionHarness = 'nanoclaw' | 'openclaw';

export interface ProvisionRecord {
  id: string;
  servingDid: string;
  agentDid: string | null;
  handle: string;
  displayName?: string;
  harness: string;
  placement: 'hosted' | 'local';
  model: { provider: string; via: BrainVia; workspace?: StaffWorkspaceConfig; memoryEmbeddings?: MemoryEmbeddingChoice };
  scopes: string[];
  status: string;
  bindingStatus?: string;
}

const SUPPORTED_HARNESSES: readonly ProvisionHarness[] = ['nanoclaw', 'openclaw'];

function parseHarness(harness: string): ProvisionHarness {
  // Return literals, not the remote string: these values also select filesystem roots.
  if (harness === 'openclaw') return 'openclaw';
  if (harness === 'nanoclaw') return 'nanoclaw';
  throw new Error(`harness is not yet implemented by the runner - only ${SUPPORTED_HARNESSES.join(', ')} are supported`);
}

/** Render a provision's envelope with the renderer matching its harness (imajin-ai#2186). */
function renderForHarness(harness: ProvisionHarness, envelope: ReturnType<typeof generateEnvelope>, kernelBaseUrl: string, controlUi?: RunProvisionOptions['controlUi']): RenderedTree {
  if (harness === 'nanoclaw') return renderNanoClaw(envelope);
  return renderOpenClaw(envelope, { kernelBaseUrl, controlUi });
}

export type ExecCompose = (args: readonly string[], cwd: string) => Promise<void>;

export interface RunProvisionOptions {
  firstRunAnswered?: boolean;
  actingDid?: string;
  /** Explicit installed OpenClaw workspace. Config and runtime are never changed here. */
  workspaceDir?: string;
  controlUi?: { publicOrigin: string; appId: string; keypairPath: string };
  kernelBaseUrl: string;
  provisionId: string;
  /** Bearer token for the owning DID's own session/app token - same auth GET /auth/api/agents/provision/:id already requires. */
  operatorToken: string;
  /** Shared secret for the boot-status callback. Required for a non-dry-run hosted run; omit to skip the callback entirely (e.g. local placements). */
  runnerToken?: string;
  /** Defaults to `deploy/<harness>/rendered/<handle>` relative to the current working directory. */
  outDir?: string;
  /** Defaults to `deploy/<harness>` relative to the current working directory. */
  composeDir?: string;
  /** When true (the CLI's `--dry-run` default), no files are written, no compose command runs, and no callback is sent - only the plan is reported. */
  dryRun?: boolean;
  /** Injectable for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Injectable for tests; defaults to shelling out to `docker compose`. */
  execCompose?: ExecCompose;
}

export interface RunProvisionResult {
  provision: ProvisionRecord;
  outDir: string;
  /** Absolute paths this run wrote (or, under `dryRun`, would have written). */
  filesWritten: string[];
  composeRan: boolean;
  callbackSent: boolean;
}

function stripTrailingSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

/** Matches the slug shape the kernel's own `deriveHandle` always produces (apps/kernel/src/lib/auth/agent-provisioner.ts): lowercase alphanumerics, dashes, and underscores only. */
const SAFE_HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,78}$/;

/**
 * Validates that a kernel-provided `handle` is safe to use as a path segment
 * before it's joined into a filesystem path, guarding against both path
 * traversal (CWE-22, e.g. a handle containing `../`) and log injection
 * (CWE-117 / SonarCloud tssecurity:S5145) once that path is reported back to
 * the operator. Unlike a transform (escaping) function, this validate-or-throw
 * check never lets a value that fails the allow-list reach any sink at all.
 */
function assertSafeHandle(handle: string): string {
  if (!SAFE_HANDLE_PATTERN.test(handle)) {
    throw new Error('Provision handle received from the kernel contains unexpected characters');
  }
  return handle;
}

async function fetchProvision(kernelBaseUrl: string, provisionId: string, operatorToken: string, fetchImpl: typeof fetch, actingDid?: string): Promise<{ provision: ProvisionRecord; delegationGrants: readonly DelegationGrantRef[] }> {
  const res = await fetchImpl(`${stripTrailingSlash(kernelBaseUrl)}/auth/api/agents/provision/${encodeURIComponent(provisionId)}`, {
    headers: { Authorization: `Bearer ${operatorToken}`, ...(actingDid ? { 'x-acting-as': actingDid } : {}) },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch provision ${provisionId}: ${res.status}`);
  }
  const body = (await res.json()) as { provision: ProvisionRecord; delegationGrants?: DelegationGrantRef[] };
  // Older kernels cannot supply a live snapshot: never substitute historical scopes or IDs.
  return { provision: body.provision, delegationGrants: body.delegationGrants ?? [] };
}

/**
 * Mirrors the kernel's own `envelopeInputFromRow` (apps/kernel/src/lib/auth/agent-provisioner.ts) - deterministic from the provision's stored, non-secret fields.
 * The guard below intentionally omits `provision.id`/`provision.status` from the thrown message: those are kernel-response fields, and interpolating them into an Error that may propagate to a console sink would make this function part of a log-injection taint path (SonarCloud tssecurity:S5145) for no real diagnostic benefit — the caller already knows which provision it asked for.
 */
function envelopeInputFor(provision: ProvisionRecord): ContextEnvelopeInput {
  if (!provision.agentDid) {
    throw new Error('Provision has no agent identity yet');
  }
  return {
    agentDid: provision.agentDid,
    ownerDid: provision.servingDid,
    handle: provision.handle,
    intent: {
      memoryEmbeddings: provision.model.memoryEmbeddings,
      scopes: provision.scopes,
      busRoutes: [{ eventType: 'chat.message.received', description: 'Inbound DM dispatch to the runtime.' }],
      brain: { placement: 'hosted', provider: provision.model.provider, via: provision.model.via },
      purpose: `Agent provisioned for ${provision.servingDid}.`,
    },
  };
}

async function defaultExecCompose(args: readonly string[], cwd: string): Promise<void> {
  const { execFile } = await import('node:child_process');
  await new Promise<void>((resolve, reject) => {
    execFile('docker', ['compose', ...args], { cwd }, (err) => (err ? reject(err) : resolve()));
  });
}

async function pinnedBundle(provision: ProvisionRecord, opts: RunProvisionOptions): Promise<RenderedTree> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const response = await fetchImpl(`${stripTrailingSlash(opts.kernelBaseUrl)}/auth/api/agents/provision/${encodeURIComponent(opts.provisionId)}/bundle`, {
    headers: { Authorization: `Bearer ${opts.operatorToken}`, ...(opts.actingDid ? { 'x-acting-as': opts.actingDid } : {}) },
  });
  if (!response.ok) throw new Error('Failed to fetch pinned staff bundle');
  const rendered = await response.json() as RenderedTree;
  if (rendered.harness !== 'openclaw' || !Array.isArray(rendered.files)) throw new Error('Invalid pinned staff bundle');
  const receipt = rendered.files.find(file => file.relativePath === 'openclaw/WORKSPACE-RECEIPT.json');
  if (!receipt) throw new Error('Pinned staff bundle receipt mismatch');
  const metadata = JSON.parse(receipt.content);
  const expected = provision.model.workspace!.source;
  if (metadata.source?.commit !== expected.commit || metadata.source?.repo !== expected.repo
    || metadata.source?.path !== expected.path || metadata.ownerDid !== provision.servingDid
    || metadata.agentDid !== provision.agentDid) {
    throw new Error('Pinned staff bundle receipt mismatch');
  }
  return rendered;
}

async function provisionTree(provision: ProvisionRecord, harness: ProvisionHarness, grants: readonly DelegationGrantRef[], opts: RunProvisionOptions) {
  if (opts.workspaceDir && !provision.model.workspace) throw new Error('Installed workspace apply requires a pinned staff template source');
  if ((provision.model.workspace || opts.workspaceDir) && harness !== 'openclaw') throw new Error('Staff workspace apply requires OpenClaw');
  if (opts.controlUi && harness !== 'openclaw') throw new Error('Control UI ingress requires OpenClaw');
  if (provision.model.workspace && opts.controlUi) throw new Error('Configure Control UI separately when applying a pinned staff bundle');
  const envelope = generateEnvelope({ ...envelopeInputFor(provision), delegationGrants: grants });
  const rendered = provision.model.workspace ? await pinnedBundle(provision, opts)
    : renderForHarness(harness, envelope, opts.kernelBaseUrl, opts.controlUi);
  if (harness === 'openclaw') verifyOpenClawNotifications(rendered, provision.agentDid!);
  for (const file of rendered.files) {
    if (!/^[a-zA-Z0-9_./-]+$/.test(file.relativePath)
      || file.relativePath.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Invalid rendered bundle path');
    assertNoTemplateTokens(file.content);
  }
  return rendered;
}

export async function runProvision(opts: RunProvisionOptions): Promise<RunProvisionResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const dryRun = opts.dryRun ?? false;
  const { provision, delegationGrants } = await fetchProvision(opts.kernelBaseUrl, opts.provisionId, opts.operatorToken, fetchImpl, opts.actingDid);
  if (provision.bindingStatus && provision.bindingStatus !== 'accepted') {
    throw new Error('Employee binding is not accepted; runtime preparation refused');
  }
  const harness = parseHarness(provision.harness);
  const rendered = await provisionTree(provision, harness, delegationGrants, opts);
  const outDir = opts.outDir ?? join('deploy', harness, 'rendered', assertSafeHandle(provision.handle));

  const filesWritten: string[] = [];
  if (opts.workspaceDir) {
    filesWritten.push(...applyWorkspace(opts.workspaceDir, rendered, {
      dryRun, firstRunAnswered: opts.firstRunAnswered,
    }));
  }
  // Protect continuity in staged bundles too, not only when applying to an installed workspace.
  const stagedWorkspace = harness === 'openclaw' ? join(outDir, 'openclaw') : undefined;
  const manifest = workspaceManifest(rendered);
  if (stagedWorkspace) filesWritten.push(...applyWorkspace(stagedWorkspace, rendered, { dryRun, firstRunAnswered: opts.firstRunAnswered }));
  for (const file of rendered.files) {
    if (stagedWorkspace && isWorkspaceFile(file.relativePath, manifest)) continue;
    const fullPath = join(outDir, file.relativePath);
    if (!dryRun) {
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, file.content, 'utf-8');
    }
    filesWritten.push(fullPath);
  }

  let composeRan = false;
  if (provision.placement === 'hosted' && !dryRun && !opts.workspaceDir) {
    const composeDir = opts.composeDir ?? join('deploy', harness);
    const exec = opts.execCompose ?? defaultExecCompose;
    await exec(['build'], composeDir);
    await exec(['up', '-d'], composeDir);
    composeRan = true;
  }

  let callbackSent = false;
  if (provision.placement === 'hosted' && !dryRun && opts.runnerToken && !opts.workspaceDir) {
    // Use the operator-supplied `opts.provisionId` (already validated by the CLI, and the same
    // id the GET above was scoped to) rather than the server-returned `provision.id`, so the
    // callback URL is never built from unsanitized/tainted response data (SonarCloud tssecurity:S7044/S8476).
    await fetchImpl(`${stripTrailingSlash(opts.kernelBaseUrl)}/auth/api/agents/provision/${encodeURIComponent(opts.provisionId)}/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-provisioner-runner-token': opts.runnerToken },
      body: JSON.stringify({ status: 'booted' }),
    });
    callbackSent = true;
  }

  return { provision, outDir, filesWritten, composeRan, callbackSent };
}
