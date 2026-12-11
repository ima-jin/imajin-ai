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
  type RenderedTree,
} from '@imajin/claw-envelope';

export type ProvisionHarness = 'nanoclaw' | 'openclaw';

export interface ProvisionRecord {
  id: string;
  servingDid: string;
  agentDid: string | null;
  handle: string;
  harness: string;
  placement: 'hosted' | 'local';
  model: { provider: string; via: BrainVia };
  scopes: string[];
  status: string;
}

const SUPPORTED_HARNESSES: readonly ProvisionHarness[] = ['nanoclaw', 'openclaw'];

function isSupportedHarness(harness: string): harness is ProvisionHarness {
  return (SUPPORTED_HARNESSES as readonly string[]).includes(harness);
}

/** Render a provision's envelope with the renderer matching its harness (imajin-ai#2186). */
function renderForHarness(harness: ProvisionHarness, envelope: ReturnType<typeof generateEnvelope>, kernelBaseUrl: string, controlUi?: RunProvisionOptions['controlUi']): RenderedTree {
  if (harness === 'nanoclaw') return renderNanoClaw(envelope);
  return renderOpenClaw(envelope, { kernelBaseUrl, controlUi });
}

export type ExecCompose = (args: readonly string[], cwd: string) => Promise<void>;

export interface RunProvisionOptions {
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

async function fetchProvision(kernelBaseUrl: string, provisionId: string, operatorToken: string, fetchImpl: typeof fetch): Promise<ProvisionRecord> {
  const res = await fetchImpl(`${stripTrailingSlash(kernelBaseUrl)}/auth/api/agents/provision/${encodeURIComponent(provisionId)}`, {
    headers: { Authorization: `Bearer ${operatorToken}` },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch provision ${provisionId}: ${res.status}`);
  }
  const body = (await res.json()) as { provision: ProvisionRecord };
  return body.provision;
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

export async function runProvision(opts: RunProvisionOptions): Promise<RunProvisionResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const dryRun = opts.dryRun ?? false;

  const provision = await fetchProvision(opts.kernelBaseUrl, opts.provisionId, opts.operatorToken, fetchImpl);

  if (!isSupportedHarness(provision.harness)) {
    // Deliberately doesn't interpolate provision.harness (kernel-response data) into the message - see envelopeInputFor's comment above.
    throw new Error(`harness is not yet implemented by the runner - only ${SUPPORTED_HARNESSES.join(', ')} are supported`);
  }
  const harness = provision.harness;

  const envelope = generateEnvelope(envelopeInputFor(provision));
  if (opts.controlUi && harness !== 'openclaw') throw new Error('Control UI ingress requires OpenClaw');
  const rendered = renderForHarness(harness, envelope, opts.kernelBaseUrl, opts.controlUi);
  const outDir = opts.outDir ?? join('deploy', harness, 'rendered', assertSafeHandle(provision.handle));

  const filesWritten: string[] = [];
  for (const file of rendered.files) {
    const fullPath = join(outDir, file.relativePath);
    if (!dryRun) {
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, file.content, 'utf-8');
    }
    filesWritten.push(fullPath);
  }

  let composeRan = false;
  if (provision.placement === 'hosted' && !dryRun) {
    const composeDir = opts.composeDir ?? join('deploy', harness);
    const exec = opts.execCompose ?? defaultExecCompose;
    await exec(['build'], composeDir);
    await exec(['up', '-d'], composeDir);
    composeRan = true;
  }

  let callbackSent = false;
  if (provision.placement === 'hosted' && !dryRun && opts.runnerToken) {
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
