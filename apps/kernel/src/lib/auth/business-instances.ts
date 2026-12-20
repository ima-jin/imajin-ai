import { requireAuth, resolveActingDid } from '@imajin/auth';
import { isActiveGroupMember } from './group-membership';
import { InstanceError, requireBusiness } from './instance-registry';

/** A selector never grants access: recheck the authenticated human's live membership. */
export async function requireBusinessViewer(request: Request) {
  const auth = await requireAuth(request, { service: 'auth', allowMemberActAs: true });
  if ('error' in auth) return auth;
  const { identity } = auth;
  const ownerDid = new URL(request.url).searchParams.get('orgDid') || resolveActingDid(identity);
  if (identity.actingFor || identity.subtype !== 'human'
    || !await isActiveGroupMember(ownerDid, identity.id, undefined, { activeHuman: true })) {
    return { error: 'Organization membership required', status: 403 };
  }
  try { await requireBusiness(ownerDid); }
  catch (error) {
    if (error instanceof InstanceError) return { error: error.message, status: error.status };
    throw error;
  }
  const canManage = resolveActingDid(identity) === ownerDid
    && await isActiveGroupMember(ownerDid, identity.id, undefined, {
      activeHuman: true, roles: ['owner', 'admin'], service: 'auth',
    });
  return { ownerDid, canManage };
}
