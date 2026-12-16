import { NextRequest, NextResponse } from 'next/server';
import { getProvision, renderEnvelopeForRow, ProvisionError } from '@/src/lib/auth/agent-provisioner';
import { resolveCallerIdentity, isCallerIdentityError } from '@/src/lib/auth/require-caller-did';
import { createLogger } from '@imajin/logger';
import { addPassthroughBundle } from '@/src/lib/auth/passthrough-bundle';
import { prepareProvisionWakeHook, needsProvisionWakeHook } from '@/src/lib/auth/provision-wake-hook';

const log = createLogger('kernel');

/** Prepare an existing staff/local provision without minting another agent identity. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await resolveCallerIdentity(request, { grantManagement: true });
  if (isCallerIdentityError(auth)) return auth.errorResponse;
  const { id } = await params;
  try {
    const provision = await getProvision(id);
    if (!provision) return NextResponse.json({ error: 'Provision not found' }, { status: 404 });
    if (provision.servingDid !== auth.callerDid || provision.status === 'revoked'
      || (provision.bindingStatus && provision.bindingStatus !== 'accepted')) {
      return NextResponse.json({ error: 'Not authorized to prepare this provision' }, { status: 403 });
    }
    if (!provision.agentDid || !needsProvisionWakeHook(provision)) {
      return NextResponse.json({ error: 'Wake preparation requires an OpenClaw provision with an agent identity' }, { status: 400 });
    }
    const prepared = await prepareProvisionWakeHook(id, auth.callerDid);
    return NextResponse.json({ ...prepared, status: 'sealed' }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Unable to prepare sealed wake hook' }, { status: 409 });
  }
}

/**
 * GET /auth/api/agents/provision/[id]/bundle
 *
 * `placement: 'local'` only (#1933 deliverable 2): returns the full
 * rendered file tree (file contents included — this is the one place full
 * envelope content is served; the provision record itself only stores a
 * file-name manifest) so the Agent View UI's "Download bundle" action can
 * hand the owner a ready-to-run NanoClaw workspace + `deploy/nanoclaw`
 * compose files + an env template with variable NAMES only.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await resolveCallerIdentity(request);
  if (isCallerIdentityError(auth)) {
    return auth.errorResponse;
  }
  const { callerDid } = auth;
  const { id } = await params;

  try {
    const provision = await getProvision(id);
    if (!provision) {
      return NextResponse.json({ error: 'Provision not found' }, { status: 404 });
    }
    if (provision.status === 'revoked') {
      return NextResponse.json({ error: 'Provision revoked' }, { status: 403 });
    }
    if (provision.servingDid !== callerDid) {
      return NextResponse.json({ error: "Not authorized to download this provision's bundle" }, { status: 403 });
    }
    if (provision.placement !== 'local' && !(provision.model as { workspace?: unknown })?.workspace) {
      return NextResponse.json({ error: "Only placement: 'local' provisions have a downloadable bundle - 'hosted' provisions are materialized by the runner" }, { status: 400 });
    }

    const envelope = await renderEnvelopeForRow(provision);
    const rendered = provision.harness === 'openclaw' ? await addPassthroughBundle(envelope) : envelope;
    return NextResponse.json({ harness: rendered.harness, files: rendered.files, manualSteps: rendered.manualSteps });
  } catch (error) {
    if (error instanceof ProvisionError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    log.error({ err: String(error) }, '[agents/provision/bundle] Error');
    return NextResponse.json({ error: 'Failed to build bundle' }, { status: 500 });
  }
}
