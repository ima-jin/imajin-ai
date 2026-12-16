import { requireAuth, resolveActingDid } from '@imajin/auth';
import { isOrgServiceAdmin } from '@/src/lib/auth/agent-employee';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { db, attestations } from '@/src/db';
import { connectionSlot } from '@/src/lib/kernel/connection-slots';
import { recordConnectorRegistration } from '@/src/lib/kernel/connector-registry-store';
import { installationCredential, installationField, sealInstallation } from '@/src/lib/github/installation';

/** Direct org-admin custody only; app/agent tokens never acquire App credentials. */
export async function POST(request: Request): Promise<Response> {
  try {
    if (request.headers.has('authorization')) return Response.json({ error: 'Human session required' }, { status: 403 });
    const auth = await requireAuth(request, { service: 'github', allowMemberActAs: true });
    if ('error' in auth) return Response.json({ error: 'Authentication required' }, { status: auth.status });
    const ownerDid = auth.identity.actingAs ?? resolveActingDid(auth.identity);
    if (auth.identity.subtype !== 'human' || auth.identity.actingFor || ownerDid === auth.identity.id
      || !await isOrgServiceAdmin(ownerDid, auth.identity.id, 'github')) {
      return Response.json({ error: 'Act as an organization with a current owner or admin session' }, { status: 403 });
    }
    const body = await request.json();
    const credential = installationCredential(body);
    if (!credential || (body.slot !== undefined && typeof body.slot !== 'string')) {
      return Response.json({ error: 'Valid appId, installationId, privateKeyPem and slot required' }, { status: 400 });
    }
    let slot: string;
    try { slot = connectionSlot(body.slot); } catch {
      return Response.json({ error: 'Invalid connection slot' }, { status: 400 });
    }
    const audit = await prepareMechanicalAttestation({
      subjectDid: ownerDid, type: 'connector.org-held', contextType: 'github', contextId: slot,
      payload: { actorDid: auth.identity.id, ownerDid, slot, appId: credential.appId,
        installationId: credential.installationId, action: 'installation-connect', phase: 'requested' },
    });
    await db.insert(attestations).values(audit);
    await sealInstallation(ownerDid, slot, credential);
    await recordConnectorRegistration({
      ownerDid, provider: 'github', slot, sealedKeyField: installationField(ownerDid, slot),
      orgSealProvenance: { loadedByDid: auth.identity.id, loadedAt: new Date() },
    });
    return Response.json({ slot, audienceDid: `did:imajin:github-installation:${slot}` }, { status: 201 });
  } catch {
    return Response.json({ error: 'GitHub installation setup unavailable' }, { status: 400 });
  }
}
