import { createHash } from 'node:crypto';
import { publicKeyDid } from '../owner-box/identity.mjs';

export async function kernelClient(config, identity, wire, transport = globalThis.fetch) {
  const token = await wire.authenticateBootstrapIdentity(config.authServiceUrl, identity);
  const origin = new globalThis.URL(config.authServiceUrl).origin;
  const call = async (method, path, body, acting = true) => {
    try {
      const response = await transport(`${origin}${path}`, {
        method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
          ...(acting ? { 'X-Acting-As': config.ownerDid } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error', signal: globalThis.AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error('Kernel operation refused');
      return await response.json();
    } catch { throw new Error('Runner kernel operation refused'); }
  };
  const signature = contentHash => {
    const decidedAt = new Date().toISOString();
    return { decidedAt, operatorSignature: { alg: 'ed25519',
      keyId: wire.crypto.getPublicKey(identity.privateKey),
      sig: wire.crypto.signSync(wire.countersignedMessage({ contentHash, decision: 'approve', decidedAt }), identity.privateKey) } };
  };
  return {
    async authorize() {
      // Business, live membership and human/non-delegated authority are server checked.
      await call('GET', '/auth/api/agents/instances');
    },
    async prepare(name) {
      const result = await call('POST', '/auth/api/agents/instances', {
        name, handle: `${name}-jin`, target: 'owner-box', harness: 'github-actions',
        template: `ima-jin/imajin-ai@${config.sourceRef}:deploy/hetzner-runner`,
      });
      const instance = result.instance;
      if (!/^inst_[A-Za-z0-9_-]+$/.test(instance?.instanceId) || instance.ownerDid !== config.ownerDid) throw new Error('Foreign instance response');
      try {
        // This read additionally requires the live OWNER role, not admin-only.
        await call('GET', `/auth/api/agents/instances/${instance.instanceId}`);
      } catch (error) {
        await call('POST', `/auth/api/agents/instances/${instance.instanceId}`, { action: 'destroy' });
        throw error;
      }
      return { instanceId: instance.instanceId };
    },
    async approve(instanceId, claim) {
      if (claim?.instanceId !== instanceId || !/^bclaim_[a-f0-9]{32}$/.test(claim.claimId)
        || !/^[A-F0-9]{12}$/.test(claim.code) || !/^[a-f0-9]{64}$/.test(claim.boxPublicKey)
        || !/^[a-f0-9]{64}$/.test(claim.recipient?.publicKey)
        || claim.recipient?.did !== publicKeyDid(claim.recipient.publicKey)
        || !wire.crypto.verifySync(claim.recipient.proof,
          wire.boxRecipientContent(instanceId, claim.boxPublicKey, claim.recipient.did, claim.recipient.publicKey),
          claim.recipient.publicKey)) throw new Error('Invalid VM recipient proof');
      await call('POST', `/auth/api/agents/instances/${instanceId}/claim`, {
        code: claim.code, ...signature(wire.boxClaimContent(instanceId, claim.code, config.ownerDid)),
      });
      return claim.recipient.did;
    },
    async grant({ name, value, recipientDid, expiresAt }) {
      const purpose = 'ci.hetzner.jit';
      const expiry = new Date(expiresAt).toISOString();
      const proposal = await call('POST', '/api/vault/import', {
        ownerDid: config.ownerDid, consumerDid: recipientDid, purpose, secret: value,
        expiresAt: expiry, label: name,
      });
      if (!/^vimport_[A-Za-z0-9_-]+$/.test(proposal.proposalId)) throw new Error('Invalid import proposal');
      // The Inbox witness is explicitly the HUMAN; it is not an ownership fallback.
      const inbox = await call('GET', '/jin/api/operator-approvals?source=vault', undefined, false);
      const card = inbox.approvals?.find(item => item.proposalId === proposal.proposalId);
      if (!card || card.source !== 'vault' || card.kind !== 'vault:import' || card.status !== 'pending'
        || card.detail?.ownerDid !== config.ownerDid || card.detail.consumerDid !== recipientDid
        || card.detail.purpose !== purpose || card.detail.expiresAt !== expiry || card.detail.label !== name
        || card.detail.fingerprint !== createHash('sha256').update(value).digest('hex')) throw new Error('Import proposal binding mismatch');
      const decision = await call('POST', `/jin/api/operator-approvals/${proposal.proposalId}/decision`, {
        decision: 'approve', ...signature(card.contentHash),
      }, false);
      if (decision.executionError) throw new Error('JIT grant execution refused');
      const imported = await call('GET', `/api/vault/import?ownerDid=${encodeURIComponent(config.ownerDid)}`);
      const grant = imported.cards?.find(item => item.fingerprint === card.detail.fingerprint
        && item.consumerDid === recipientDid && item.purpose === purpose && item.ownerDid === config.ownerDid
        && item.label === name && item.expiresAt === expiry && item.status === 'active');
      if (!grant?.grantId || !wire.isImportedKeyField(grant.field)) throw new Error('JIT grant metadata unavailable');
      return { field: grant.field, grantId: grant.grantId, recipientDid, expiresAt };
    },
    async retire({ instanceId, field }) {
      if (field && !wire.isImportedKeyField(field)) throw new Error('Invalid JIT field');
      if (instanceId && !/^inst_[A-Za-z0-9_-]+$/.test(instanceId)) throw new Error('Invalid instance');
      const outcomes = [];
      if (field) {
        outcomes.push(call('DELETE', '/api/vault/import', { ownerDid: config.ownerDid, field }));
      }
      if (instanceId) {
        outcomes.push(call('POST', `/auth/api/agents/instances/${instanceId}`, { action: 'destroy' }));
      }
      const settled = await Promise.allSettled(outcomes);
      if (settled.some(item => item.status === 'rejected')) throw new Error('Principal retirement pending');
    },
  };
}
