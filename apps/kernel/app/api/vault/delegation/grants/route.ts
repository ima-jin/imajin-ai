import { NextResponse } from 'next/server';
import { requireAuth, authErrorResponse } from '@imajin/auth';
import { createLogger } from '@imajin/logger';
import { listGrantsForGrantee } from '@/src/lib/vault';
import { toVaultErrorResponse } from '@/src/lib/vault/errors';
import { deploymentReadRoute, isDeploymentReadRequest } from '@/src/lib/vault/deployment-read-route';
import { boxRecipientBinding } from '@/src/lib/auth/box-recipient-auth';

const log = createLogger('kernel');

/**
 * GET /api/vault/delegation/grants — an agent's self-service view of its own
 * `vault_delegation_grants` rows (#2231 remote human -> agent credential
 * handoff).
 *
 * Session/bearer-authenticated as the agent DID itself (`requireAuth`), NOT
 * `requireAdmin` — unlike `/api/vault/delegation/grant` (which the node's own
 * owner agent posts to), this route is what lets an arbitrary grantee DID
 * enumerate grants issued to it. Never returns wrapped key material: the
 * value itself is only ever available via
 * `POST /api/vault/delegation/grants/{grantId}/fetch`.
 *
 * `?purpose=` narrows the list to grants carrying that exact `purpose` label
 * (e.g. `?purpose=gha-runner-registration`), so an agent that expects many
 * unrelated grants can find the ones relevant to a specific task without
 * fetching or inspecting the rest.
 *
 * Each item also carries `ackOutcome`/`ackedAt`/`ackEvidence` (#2235,
 * null when the grant has not been acked yet), so the owner-facing view can
 * show fetched -> acked/failed without a separate round trip.
 */
export async function GET(request: Request) {
  if (isDeploymentReadRequest(request)) return deploymentReadRoute(request, 'list');
  const authResult = await requireAuth(request);
  if ('error' in authResult) {
    return authErrorResponse(authResult);
  }

  const granteeDid = authResult.identity.id;
  const purpose = new URL(request.url).searchParams.get('purpose');

  try {
    const box = authResult.identity.subtype === 'box' ? await boxRecipientBinding(granteeDid) : null;
    if (box && (authResult.identity.actingAs || authResult.identity.actingFor)) {
      return NextResponse.json({ error: 'Box must act as itself' }, { status: 403 });
    }
    const grants = await listGrantsForGrantee({
      granteeDid,
      purpose: purpose ?? undefined,
    });
    return NextResponse.json({ grants: box ? grants.filter(grant => grant.subject === box.ownerDid) : grants });
  } catch (error) {
    if (authResult.identity.subtype === 'box') {
      return NextResponse.json({ error: 'Box recipient unavailable' }, { status: 403 });
    }
    log.error({ err: String(error), granteeDid, purpose }, 'Vault delegation/grants listing error');
    return toVaultErrorResponse(error, 'Failed to list delegation grants', 500);
  }
}
