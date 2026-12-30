import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import type { VaultFile } from '@imajin/vault-core';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { eq, SQL } from 'drizzle-orm';
import { canonicalize, crypto, generateKeypair, hexToMultibase } from '@imajin/auth';
import { verifyChain } from '@imajin/dfos';
import { ingestOperations } from '@metalabel/dfos-web-relay';
import { decodeJwsUnsafe } from '@metalabel/dfos-protocol/crypto';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const h = vi.hoisted(() => ({
  db: null as unknown, nodeDid: '', vault: { version: 1, entries: [] } as VaultFile,
  log: vi.fn(), saveError: false, results: [] as unknown[],
}));
vi.mock('@/src/db', async () => ({
  ...await import('@/src/db/schemas/auth'), ...await import('@/src/db/schemas/profile'),
  ...await import('@/src/db/schemas/vault'),
  get db() { return h.db; },
}));
vi.mock('@imajin/bus', () => ({ publish: vi.fn().mockResolvedValue({}) }));
vi.mock('@metalabel/dfos-web-relay', async original => {
  const actual = await original<typeof import('@metalabel/dfos-web-relay')>();
  return { ...actual, ingestOperations: vi.fn(actual.ingestOperations) };
});
vi.mock('@imajin/logger', () => ({
  createLogger: () => ({ debug: h.log, info: h.log, warn: h.log, error: h.log }),
}));
vi.mock('@/src/lib/kernel/node-identity', () => ({
  getNodeDid: async () => h.nodeDid, getNodeDidFromConfig: async () => h.nodeDid,
}));
vi.mock('@/src/lib/vault/vault-repository', () => ({
  getVaultRepository: () => ({
    load: async () => structuredClone(h.vault),
    save: async (vault: VaultFile) => {
      if (h.saveError) throw new Error('Storage unavailable');
      h.vault = structuredClone(vault);
    },
  }),
}));

import { identities, identityMembers, identityChains, credentials, storedKeys, attestations } from '@/src/db/schemas/auth';
import { profiles } from '@/src/db/schemas/profile';
import { vaultDelegationGrants, vaultOwnerEnvelopes, vaultGrantRequests } from '@/src/db/schemas/vault';
import { _resetSealingCache } from '@/src/lib/vault/sealing';
import { loadAndUnseal, loadAndUnsealByGrantee, fetchGrantSecret } from '@/src/lib/vault';
import { PostgresRelayStore } from '@/src/lib/registry/relay/postgres-store';
import { relayConfig, relayOperations, relayIdentityChains, relayContentChains,
  relayOperationLog, relayRevocations, relayPublicCredentials, relayPendingOperations } from '@/src/db/schemas/relay';
import { encryptSecret } from '../encrypt';
import { repairNodeGenesis } from '../node-genesis';
import { bootstrapNodeIdentity } from '../bootstrap-node';
import { nodeDfosKeyField, nodeDfosSigningKey } from '../node-dfos-key';
import { createAttestationEntry } from '../dfos';
import { getChainEmitHealth, recordChainEmitResult } from '../chain-emit-health';
import { ingestLocalNodeOperations } from '@/src/lib/registry/relay/local-node-ingest';
import { registerKernelNodeWriter } from '@/src/lib/registry/relay/local-node-writer';

const runtimeKeys = generateKeypair();
const existingKeys = generateKeypair();
const tables = [identities, identityMembers, identityChains, credentials, storedKeys, attestations,
  profiles, vaultDelegationGrants, vaultOwnerEnvelopes, vaultGrantRequests, relayConfig,
  relayOperations, relayIdentityChains, relayContentChains, relayOperationLog, relayRevocations,
  relayPublicCredentials, relayPendingOperations];
let client: PGlite;
let database: ReturnType<typeof drizzle>;
let store: PostgresRelayStore;

function ddl(table: PgTable) {
  const config = getTableConfig(table);
  const columns = config.columns.map(column => {
    let fallback = '';
    if (['issued_at', 'created_at', 'updated_at'].includes(column.name)) fallback = ' DEFAULT now()';
    else if (typeof column.default === 'string') fallback = ` DEFAULT '${column.default}'`;
    else if (typeof column.default === 'boolean' || typeof column.default === 'number') fallback = ` DEFAULT ${column.default}`;
    else if (column.default instanceof SQL) fallback = ` DEFAULT ${new PgDialect().sqlToQuery(column.default).sql}`;
    else if (column.default !== undefined) fallback = ` DEFAULT '${JSON.stringify(column.default)}'`;
    return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${column.notNull ? ' NOT NULL' : ''}${fallback}`;
  });
  return `CREATE TABLE "${config.schema}"."${config.name}" (${columns.join(',')})`;
}
beforeAll(async () => {
  client = new PGlite();
  await client.waitReady;
  await client.exec('CREATE SCHEMA auth; CREATE SCHEMA kernel; CREATE SCHEMA profile; CREATE SCHEMA relay;');
  for (const table of tables) await client.exec(ddl(table));
  await client.exec(`
    CREATE UNIQUE INDEX node_public_key ON auth.identities(public_key);
    CREATE UNIQUE INDEX chain_dfos_did ON auth.identity_chains(dfos_did);
    CREATE UNIQUE INDEX credentials_type_value ON auth.credentials(type,value);
    CREATE UNIQUE INDEX stored_key_did ON auth.stored_keys(did);
    CREATE UNIQUE INDEX owner_field ON kernel.vault_owner_envelopes(field,key_id);
    CREATE UNIQUE INDEX relay_log_cid ON relay.relay_operation_log(cid);
    CREATE UNIQUE INDEX uniq_vault_delegation_active ON kernel.vault_delegation_grants(subject,granted_to,field,key_id) WHERE status='active';
  `);
  database = drizzle(client);
  h.db = database;
});
afterAll(async () => { await client.close(); });
beforeEach(async () => {
  vi.clearAllMocks();
  h.results = [];
  h.vault = { version: 1, entries: [] };
  h.saveError = false;
  registerKernelNodeWriter();
  vi.stubEnv('AUTH_PRIVATE_KEY', runtimeKeys.privateKey);
  vi.stubEnv('MFA_ENCRYPTION_KEY', randomBytes(32).toString('hex'));
  vi.stubEnv('REGISTRY_SERVICE_URL', 'http://relay.test/registry');
  vi.stubEnv('VAULT_OWNER_X_PUB', '');
  vi.stubEnv('VAULT_OWNER_ED_PUB', '');
  vi.stubEnv('DB_POOL_APPLICATION_NAME', 'node-genesis-test');
  _resetSealingCache();
  recordChainEmitResult(true);
  for (const table of tables) {
    const config = getTableConfig(table);
    await client.exec(`TRUNCATE "${config.schema}"."${config.name}"`);
  }
  await client.exec(`TRUNCATE relay.relay_config`);
  h.nodeDid = 'did:imajin:existing-node';
  await database.insert(identities).values({
    id: h.nodeDid, scope: 'actor', subtype: 'node', publicKey: existingKeys.publicKey, tier: 'established',
  });
  await database.insert(storedKeys).values({
    id: 'node-key', did: h.nodeDid, encryptedKey: encryptSecret(existingKeys.privateKey),
    salt: 'server-side', keyDerivation: 'aes-256-gcm',
  });
  await database.insert(relayConfig).values({ id: 'singleton', did: 'did:dfos:relay', profileArtifactJws: 'existing-profile', imajinDid: h.nodeDid });
  store = new PostgresRelayStore(database as never);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected network request')));
});
afterEach(async () => {
  const rows = await Promise.all(tables.map(table => database.select().from(table)));
  const visible = JSON.stringify([rows, h.vault, h.results, h.log.mock.calls],
    (_key, value) => typeof value === 'bigint' ? value.toString() : value);
  expect(visible.includes(existingKeys.privateKey), 'Existing node seed escaped custody').toBe(false);
  expect(visible.includes(runtimeKeys.privateKey), 'Runtime seed escaped custody').toBe(false);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  _resetSealingCache();
  Reflect.deleteProperty(globalThis, Symbol.for('imajin.dfos.local-node-writer'));
});

async function mint() {
  const result = await repairNodeGenesis();
  h.results.push(result);
  return result;
}
async function snapshot() {
  return { rows: await Promise.all(tables.map(table => database.select().from(table))), vault: structuredClone(h.vault) };
}
async function noChain() {
  expect(await database.select().from(identityChains)).toEqual([]);
  expect(await database.select().from(credentials)).toEqual([]);
  expect(await database.select().from(attestations)).toEqual([]);
  expect(await database.select().from(vaultDelegationGrants)).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
}

it('mints with the existing node key, seals custody, signs audit and accepts on the real relay; second run is a strict no-op', async () => {
  const result = await mint();
  expect(result).toMatchObject({ status: 'created', nodeDid: h.nodeDid, relayAccepted: true });
  const [chain] = await database.select().from(identityChains);
  expect((await verifyChain(chain.log)).authKeys[0].publicKeyMultibase).toBe(hexToMultibase(existingKeys.publicKey));
  expect((await store.getIdentityChain(result.dfosDid))?.log).toEqual(chain.log);
  expect(await database.select().from(credentials)).toMatchObject([{ did: h.nodeDid, type: 'dfos', value: result.dfosDid }]);
  const [audit] = await database.select().from(attestations);
  expect(audit).toMatchObject({ issuerDid: h.nodeDid, subjectDid: h.nodeDid, contextType: 'dfos.node-genesis', attestationStatus: null });
  expect(crypto.verifySync(audit.signature, canonicalize({
    subject_did: audit.subjectDid, type: audit.type, context_id: audit.contextId,
    context_type: audit.contextType, payload: audit.payload, issued_at: audit.issuedAt.getTime(),
  }), existingKeys.publicKey)).toBe(true);
  const before = await snapshot();
  vi.mocked(fetch).mockClear();
  vi.stubEnv('AUTH_PRIVATE_KEY', '');
  vi.stubEnv('MFA_ENCRYPTION_KEY', '');
  expect(await mint()).toEqual({ status: 'exists', nodeDid: h.nodeDid, dfosDid: result.dfosDid, headCid: result.headCid });
  expect(await snapshot()).toEqual(before);
  expect(fetch).not.toHaveBeenCalled();
});

it('serializes competing mint callers without creating a second chain or credential', async () => {
  const results = await Promise.all([mint(), mint()]);
  expect(results.map(result => result.status).sort()).toEqual(['created', 'exists']);
  expect(new Set(results.map(result => result.headCid)).size).toBe(1);
  expect(await database.select().from(identityChains)).toHaveLength(1);
  expect(await database.select().from(credentials)).toHaveLength(1);
});

it.each(['did:imajin:personal', 'did:imajin:organization'])('recovers from chain-lookup skips and retains acting issuer %s', async issuer => {
  const input = {
    issuer_did: issuer, subject_did: issuer, type: 'vouch', context_id: 'node-genesis-test',
    context_type: 'ops', payload: null, issued_at: new Date(),
  };
  for (let i = 0; i < 3; i++) expect(await createAttestationEntry(input)).toBe(false);
  expect(getChainEmitHealth()).toEqual({ status: 'degraded', consecutiveFailures: 3, threshold: 3 });
  expect(h.log).toHaveBeenCalledWith(expect.objectContaining({ event: 'chain.emit.degraded' }), expect.any(String));
  await mint();
  h.log.mockClear();
  input.issued_at = new Date();
  expect(await createAttestationEntry(input)).toBe(true);
  expect(getChainEmitHealth()).toEqual({ status: 'ok', consecutiveFailures: 0, threshold: 3 });
  expect(h.log).toHaveBeenCalledWith(expect.objectContaining({ event: 'chain.emit.recovered' }), expect.any(String));
  expect(JSON.stringify(h.log.mock.calls)).not.toContain('skipping chain entry');
  const calls = vi.mocked(ingestOperations).mock.calls;
  const token = calls.at(-1)![0][0];
  expect(decodeJwsUnsafe(token)!.payload.did).toBe(h.results[0] && (h.results[0] as { dfosDid: string }).dfosDid);
});

it.each(['store-error', 'rejected'])('retains the exact genesis on relay %s and refuses reminting', async fault => {
  if (fault === 'store-error') vi.mocked(ingestOperations).mockRejectedValueOnce(new Error('Store unavailable'));
  else vi.mocked(ingestOperations).mockResolvedValueOnce([{ cid: 'test', status: 'rejected', error: 'Rejected' }]);
  expect(await mint()).toMatchObject({ status: 'created', relayAccepted: false });
  const before = await snapshot();
  expect(await mint()).toMatchObject({ status: 'exists' });
  expect(await snapshot()).toEqual(before);
  expect(ingestOperations).toHaveBeenCalledOnce();
});

it.each(['missing-config', 'no-node', 'human', 'suspended', 'no-auth', 'tier1', 'no-mfa', 'bad-mfa', 'no-key', 'format', 'mismatch', 'corrupt'])(
  'refuses %s without minting or contacting the relay', async fault => {
    if (fault === 'missing-config') await client.exec('TRUNCATE relay.relay_config');
    if (fault === 'no-node') await client.exec('UPDATE relay.relay_config SET imajin_did = NULL');
    if (fault === 'human') await database.update(identities).set({ subtype: 'human' });
    if (fault === 'suspended') await database.update(identities).set({ suspendedAt: new Date() });
    if (fault === 'no-auth') vi.stubEnv('AUTH_PRIVATE_KEY', '');
    if (fault === 'tier1') { vi.stubEnv('VAULT_OWNER_X_PUB', 'configured'); vi.stubEnv('VAULT_OWNER_ED_PUB', 'configured'); }
    if (fault === 'no-mfa') vi.stubEnv('MFA_ENCRYPTION_KEY', '');
    if (fault === 'bad-mfa') vi.stubEnv('MFA_ENCRYPTION_KEY', 'invalid');
    if (fault === 'no-key') await client.exec('TRUNCATE auth.stored_keys');
    if (fault === 'format') await database.update(storedKeys).set({ keyDerivation: 'pbkdf2' });
    if (fault === 'mismatch') await database.update(storedKeys).set({ encryptedKey: encryptSecret(runtimeKeys.privateKey) });
    if (fault === 'corrupt') await database.update(storedKeys).set({ encryptedKey: 'invalid' });
    await expect(mint()).rejects.toThrow();
    await noChain();
  },
);

it('rolls back chain, credential, custody and audit when vault persistence fails', async () => {
  h.saveError = true;
  await expect(mint()).rejects.toThrow();
  await noChain();
});

it('does not allow generic export of the sealed node key, even to its grantee', async () => {
  await mint();
  const [grant] = await database.select().from(vaultDelegationGrants);
  const field = nodeDfosKeyField(h.nodeDid);
  await expect(loadAndUnseal(field)).rejects.toThrow();
  await expect(loadAndUnsealByGrantee(field, grant.grantedTo)).rejects.toThrow();
  expect(await fetchGrantSecret(grant.id, grant.grantedTo)).toEqual({ status: 'not_found' });
});

it.each(['revoked', 'expired', 'one-time', 'wrong-purpose', 'wrong-subject', 'wrong-grantee', 'duplicate', 'deleted', 'bad-seed'])(
  'fails closed for %s custody on each signing use', async fault => {
    await mint();
    if (fault === 'revoked') await database.update(vaultDelegationGrants).set({ status: 'revoked' });
    if (fault === 'expired') await database.update(vaultDelegationGrants).set({ expiresAt: new Date(0) });
    if (fault === 'one-time') await database.update(vaultDelegationGrants).set({ oneTime: true });
    if (fault === 'wrong-purpose') await database.update(vaultDelegationGrants).set({ purpose: 'other' });
    if (fault === 'wrong-subject') await database.update(vaultDelegationGrants).set({ subject: 'did:imajin:other' });
    if (fault === 'wrong-grantee') await database.update(vaultDelegationGrants).set({ grantedTo: 'did:imajin:other' });
    if (fault === 'duplicate') {
      const [grant] = await database.select().from(vaultDelegationGrants);
      await database.insert(vaultDelegationGrants).values({ ...grant, id: 'duplicate', keyId: 'different-key' });
    }
    if (fault === 'deleted') h.vault.entries = [];
    if (fault === 'bad-seed') await database.update(identities).set({ publicKey: generateKeypair().publicKey });
    await expect(nodeDfosSigningKey(h.nodeDid)).rejects.toThrow('Node DFOS signing custody unavailable');
  },
);

it('bootstraps a new node from the provisioned signer with genesis, owner, profile and relay ingest; rerun is a no-op', async () => {
  await client.exec('UPDATE relay.relay_config SET imajin_did = NULL');
  const result = await bootstrapNodeIdentity({ name: 'New Node', operatorDid: 'did:imajin:operator' });
  h.results.push(result);
  expect(result).toMatchObject({ status: 'created', relayAccepted: true });
  const [node] = await database.select().from(identities).where(eq(identities.id, result.nodeDid));
  expect(node).toMatchObject({ publicKey: runtimeKeys.publicKey, subtype: 'node', name: 'New Node' });
  expect(await database.select().from(identityMembers)).toMatchObject([{ identityDid: result.nodeDid, memberDid: 'did:imajin:operator', role: 'owner' }]);
  expect(await database.select().from(profiles)).toMatchObject([{ did: result.nodeDid, displayName: 'New Node' }]);
  const audits = await database.select().from(attestations);
  expect(audits).toEqual(expect.arrayContaining([expect.objectContaining({
    type: 'identity.created', contextType: 'node.bootstrap',
    payload: { publicKey: runtimeKeys.publicKey, name: 'New Node', operatorDid: 'did:imajin:operator' },
  })]));
  expect(await store.getIdentityChain(result.dfosDid)).toBeDefined();
  const before = await snapshot();
  expect(await bootstrapNodeIdentity()).toMatchObject({ status: 'exists', nodeDid: result.nodeDid });
  expect(await snapshot()).toEqual(before);
});

it('refuses a different node selector and missing runtime custody rather than falling back', async () => {
  await expect(nodeDfosSigningKey('did:imajin:other')).rejects.toThrow();
  vi.stubEnv('AUTH_PRIVATE_KEY', '');
  await expect(nodeDfosSigningKey(h.nodeDid)).rejects.toThrow();
});

it('ingests only verified signed operations and handles duplicates without growing relay history', async () => {
  await mint();
  const [chain] = await database.select().from(identityChains);
  const before = await snapshot();
  expect(await ingestLocalNodeOperations(chain.log)).toBe(true);
  expect(await snapshot()).toEqual(before);
  expect(await ingestLocalNodeOperations(['not-a-jws'])).toBe(false);
  expect(await snapshot()).toEqual(before);
  expect(fetch).not.toHaveBeenCalled();
});

it('uses the provisioned signer for a new node without generating another key or requiring legacy MFA custody', async () => {
  await client.exec('UPDATE relay.relay_config SET imajin_did = NULL');
  vi.stubEnv('MFA_ENCRYPTION_KEY', '');
  const result = await bootstrapNodeIdentity();
  h.nodeDid = result.nodeDid;
  expect(result.relayAccepted).toBe(true);
  const signing = await nodeDfosSigningKey(result.nodeDid);
  expect(signing.publicKeyHex).toBe(runtimeKeys.publicKey);
  const [profile] = await database.select().from(profiles);
  expect(profile.displayName).toBe('Imajin Node');
  expect(await database.select().from(identityMembers)).toEqual([]);
});

it.each(['no-auth', 'tier1', 'vault-failure'])('rolls back new-node bootstrap on %s', async fault => {
  await client.exec('UPDATE relay.relay_config SET imajin_did = NULL');
  if (fault === 'no-auth') vi.stubEnv('AUTH_PRIVATE_KEY', '');
  if (fault === 'tier1') { vi.stubEnv('VAULT_OWNER_X_PUB', 'configured'); vi.stubEnv('VAULT_OWNER_ED_PUB', 'configured'); }
  if (fault === 'vault-failure') h.saveError = true;
  const before = await snapshot();
  await expect(bootstrapNodeIdentity()).rejects.toThrow();
  expect(await snapshot()).toEqual(before);
  expect(ingestOperations).not.toHaveBeenCalled();
});

it('will not replace even a deactivated or malformed existing chain', async () => {
  await mint();
  await database.update(identityChains).set({ isDeleted: true, log: [] });
  const before = await snapshot();
  vi.mocked(ingestOperations).mockClear();
  expect(await mint()).toMatchObject({ status: 'exists' });
  expect(await snapshot()).toEqual(before);
  expect(ingestOperations).not.toHaveBeenCalled();
});
