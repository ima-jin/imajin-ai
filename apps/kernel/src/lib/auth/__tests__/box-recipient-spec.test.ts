import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const auth = parse(readFileSync('apps/kernel/api-spec/auth.yaml', 'utf8'));
const vault = parse(readFileSync('apps/kernel/api-spec/vault.yaml', 'utf8'));
const issue = auth.paths['/api/agents/box-claims'].post;
const claim = auth.paths['/api/agents/instances/{id}/claim'];

describe('box recipient public contract', () => {
  it('adds only public, proof-bound recipient fields to the existing optional claim extension', () => {
    const body = issue.requestBody.content['application/json'].schema;
    expect(body.required).toEqual(['instanceId', 'boxPublicKey']);
    expect(body.additionalProperties).toBe(false);
    expect(body.properties.recipient).toMatchObject({ additionalProperties: false, required: ['did', 'publicKey', 'proof'] });
    expect(Object.keys(body.properties.recipient.properties).sort()).toEqual(['did', 'proof', 'publicKey']);
    for (const term of ['base58', 'owner-box.recipient', 'private key never leaves', '/jin', 'serviceOf']) {
      expect(issue.description).toContain(term);
    }
  });

  it('documents owner signing, retained revocation and bootstrap token invalidation', () => {
    expect(claim.post.description).toContain('verified acting business DID');
    expect(claim.delete.description).toContain('owner-box.claim.revoke');
    expect(claim.delete.description).toContain('No rows, identities or history are deleted');
    expect(claim.delete.requestBody.content['application/json'].schema.required).toEqual(['claimId', 'decidedAt', 'operatorSignature']);
    const exchange = auth.paths['/api/agents/box-claims/exchange'].post.description;
    for (const term of ['authenticateBootstrapIdentity', 'previously issued tokens', 'grant expiry']) {
      expect(exchange.toLowerCase()).toContain(term.toLowerCase());
    }
  });

  it('documents general recipient grant binding without provider-specific worker delivery', () => {
    expect(vault.paths['/api/vault/import'].post.description).toContain('consumerDid to its recipientDid');
    expect(vault.paths['/api/vault/delegation/grants'].get.description).toContain('subject is the signed claim owner');
    expect(vault.paths['/api/vault/delegation/grants/{grantId}/fetch'].post.description).toContain('foreign-owner');
    for (const file of ['apps/kernel/README.md', 'apps/kernel/public/llms.txt', 'apps/kernel/public/llms-full.txt']) {
      expect(readFileSync(file, 'utf8')).toMatch(/box.*recipient/i);
    }
  });
});
