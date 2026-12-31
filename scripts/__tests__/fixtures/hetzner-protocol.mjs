import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import * as wire from '../../../deploy/hetzner-runner/wire.ts';

const opaque = () => randomBytes(24).toString('hex');
export function protocol(config) {
  const pair = wire.crypto.generateKeypair();
  const identity = { did: 'did:imajin:operator', privateKey: pair.privateKey };
  const requests = [];
  const principals = new Map([[identity.did, pair.publicKey]]);
  const tokens = new Map();
  const challenges = new Map();
  const state = { claimed: false, approved: false, ack: [], retired: false };
  const ok = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const transport = async (url, options = {}) => {
    const path = new URL(url).pathname;
    const body = options.body ? JSON.parse(options.body) : {};
    requests.push({ path, ...options, parsed: body });
    const actor = tokens.get(options.headers?.Authorization?.slice(7));
    if (path === '/auth/api/challenge') {
      const challengeId = opaque(); const challenge = opaque();
      challenges.set(challengeId, { did: body.id, challenge });
      return ok({ challengeId, challenge });
    }
    if (path === '/auth/api/authenticate') {
      const challenge = challenges.get(body.challengeId);
      if (challenge?.did !== body.id || !wire.crypto.verifySync(body.signature, challenge.challenge, principals.get(body.id))) return ok({}, 403);
      const token = opaque(); tokens.set(token, body.id);
      challenges.delete(body.challengeId);
      return ok({ token });
    }
    if (path.includes('/box-claims/exchange')) {
      if (!state.approved) return ok({}, 428);
      if (body.exchangeToken !== state.exchangeToken || body.instanceId !== 'inst_ci') return ok({}, 403);
      state.claimed = true;
      return ok({ instanceId: 'inst_ci', recipientDid: state.claim.recipient.did });
    }
    if (path.endsWith('/box-claims')) {
      state.claim = body;
      state.exchangeToken = opaque();
      return ok({ claimId: `bclaim_${randomBytes(16).toString('hex')}`, code: 'ABCDEF123456', exchangeToken: state.exchangeToken });
    }
    if (path.includes('/vault/delegation/grants/')) {
      if (actor !== state.grant?.consumerDid || !state.claimed || state.revoked || Date.parse(state.grant.expiresAt) <= Date.now()) return ok({}, 403);
      if (path.endsWith('/fetch')) return ok({ ok: true, field: 'vault-imported-key:vimport_ci', value: state.grant.secret });
      if (path.endsWith('/ack')) { state.ack.push(body); return ok({ ok: true }); }
    }
    const personalInbox = path.startsWith('/jin/');
    if (actor !== identity.did || (!personalInbox && options.headers?.['X-Acting-As'] !== config.ownerDid)) return ok({}, 403);
    if (path === '/auth/api/agents/instances' && options.method === 'GET') return ok({ instances: [] });
    if (path === '/auth/api/agents/instances') return ok({ instance: { instanceId: 'inst_ci', ownerDid: config.ownerDid } });
    if (path === '/auth/api/agents/instances/inst_ci/claim') {
      const contentHash = wire.boxClaimContent('inst_ci', body.code, config.ownerDid);
      if (!wire.crypto.verifySync(body.operatorSignature.sig,
        wire.countersignedMessage({ contentHash, decision: 'approve', decidedAt: body.decidedAt }), pair.publicKey)) return ok({}, 403);
      state.approved = true;
      principals.set(state.claim.recipient.did, state.claim.recipient.publicKey);
      return ok({ status: 'approved' });
    }
    if (path === '/auth/api/agents/instances/inst_ci') {
      if (body.action === 'destroy') state.retired = true;
      return ok({ instance: { instanceId: 'inst_ci' } });
    }
    if (path === '/api/vault/import' && options.method === 'POST') {
      state.grant = body;
      state.fingerprint = createHash('sha256').update(body.secret).digest('hex');
      return ok({ proposalId: 'vimport_ci', fingerprint: state.fingerprint });
    }
    if (path === '/jin/api/operator-approvals') {
      return ok({ approvals: [{ proposalId: 'vimport_ci', source: 'vault', kind: 'vault:import', status: 'pending',
        contentHash: state.fingerprint, detail: { ...state.grant, secret: undefined, fingerprint: state.fingerprint } }] });
    }
    if (path === '/jin/api/operator-approvals/vimport_ci/decision') {
      if (options.headers['X-Acting-As'] || !wire.crypto.verifySync(body.operatorSignature.sig,
        wire.countersignedMessage({ contentHash: state.fingerprint, decision: 'approve', decidedAt: body.decidedAt }), pair.publicKey)) return ok({}, 403);
      return ok({ approval: { status: 'approved' } });
    }
    if (path === '/api/vault/import' && options.method === 'DELETE') { state.revoked = true; return ok({ status: 'revoked' }); }
    if (path === '/api/vault/import') return ok({ cards: [{ ...state.grant, secret: undefined,
      fingerprint: state.fingerprint, status: 'active', grantId: 'vdg_ci', field: 'vault-imported-key:vimport_ci' }] });
    return ok({}, 404);
  };
  return { identity, state, transport, requests, wire, sleep: () => delay(0) };
}
