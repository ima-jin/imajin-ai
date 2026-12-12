import { and, eq, isNull } from 'drizzle-orm';
import type { AppAuthContext } from '@imajin/auth';
import { db, agentProvisions, registryApps, identities, attestations } from '@/src/db';
import { introspectGrant } from './grants';
import { isLiveAppAuthorization } from './live-app-authorization';
import { instanceBindings } from './instance-bindings';

async function controlOwner(agentDid: string): Promise<string | null> {
  const provisions = await db.select().from(agentProvisions).where(eq(agentProvisions.agentDid, agentDid));
  // Existing provisions remain authoritative, including refusals; never bypass retirement.
  if (provisions.length) {
    if (provisions.length !== 1) return null;
    const provision = provisions[0];
    return !provision.revokedAt && provision.harness === 'openclaw'
      && ['envelope_rendered', 'booted'].includes(provision.status) ? provision.servingDid : null;
  }
  const bindings = await instanceBindings({ agentDid });
  if (bindings.length !== 1) return null;
  const binding = bindings[0];
  return binding.harness === 'openclaw' && binding.state === 'started' ? binding.ownerDid : null;
}

/** The registered agent, not a request-selected owner, defines the box boundary. */
export async function controlAccess(auth: AppAuthContext): Promise<string | null> {
  if (auth.isServiceToken || !auth.userDid || auth.actingFor) return null;
  const [app] = await db.select().from(registryApps)
    .where(and(eq(registryApps.appDid, auth.appDid), eq(registryApps.status, 'active'))).limit(1);
  if (!app || app.revokedAt) return null;
  const [agent] = await db.select().from(identities)
    .where(and(eq(identities.id, auth.appDid), eq(identities.subtype, 'agent'), isNull(identities.suspendedAt))).limit(1);
  if (!agent) return null;
  const ownerDid = await controlOwner(auth.appDid);
  if (!ownerDid || ownerDid !== app.ownerDid) return null;
  const [consent] = await db.select().from(attestations).where(and(
    eq(attestations.id, auth.attestationId), eq(attestations.type, 'app.authorized'),
    eq(attestations.issuerDid, auth.userDid), eq(attestations.subjectDid, auth.appDid),
  )).limit(1);
  if (!consent || !isLiveAppAuthorization(consent)) return null;
  // requireAppAuth has verified current controller role and auth-service access.
  const did = auth.actingAs ?? auth.userDid;
  if (did === ownerDid) return did;
  const grant = await introspectGrant({
    agentDid: did, delegatorDid: ownerDid,
    capability: 'runtime:operate', targetDid: auth.appDid,
  });
  return grant.authorized ? did : null;
}
