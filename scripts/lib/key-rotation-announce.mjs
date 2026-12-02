/**
 * Operator-only node identity publication and contained driver configuration.
 * Only public keys reach the transaction; the CLI owns env-file reading and
 * connection lifetime. No shell or kernel imports.
 * The ceremony's retained, dual-signed key.rotated record is filed in step 9.
 */
export function rotationDatabaseOptions(databaseUrl) {
  const target = new URL(databaseUrl);
  if (!['postgres:', 'postgresql:'].includes(target.protocol) || !target.hostname || !target.username || target.pathname.length < 2) {
    throw new Error('A complete PostgreSQL URL is required');
  }
  return {
    host: target.hostname,
    port: Number(target.port || 5432),
    user: decodeURIComponent(target.username),
    database: decodeURIComponent(target.pathname.slice(1)),
    // A function is intentionally truthy even for an empty password. postgres.js
    // would otherwise fall through to process.env.PGPASSWORD for that case.
    password: () => decodeURIComponent(target.password),
    max: 1,
    debug: false,
    connect_timeout: 10,
    connection: { application_name: 'key-rotation', statement_timeout: 10000, lock_timeout: 5000 },
    onnotice: () => { /* Database notices must not enter operator transcripts. */ },
  };
}

function configError(config, nodeDid, relayDid) {
  if (config.length !== 1 || config[0].imajin_did !== nodeDid) {
    return 'FAIL: node DID must match relay_config; no fallback or caller-selected identity is allowed';
  }
  if (nodeDid === config[0].did || nodeDid === relayDid) {
    return 'FAIL: refusing to change the separate relay identity';
  }
}

function isSingleKeyNode(identity) {
  if (identity.length !== 1) return false;
  const row = identity[0];
  return row.scope === 'actor' && row.subtype === 'node' && row.suspended_at === null && row.key_roles === null;
}

export async function announceNodeKey({ sql, nodeDid, relayDid, checkOnly, oldPublicKey, newPublicKey }) {
  return sql.begin(async (tx) => {
    const config = await tx`
      SELECT imajin_did, did FROM relay.relay_config
      WHERE id = 'singleton' FOR UPDATE
    `;
    const error = configError(config, nodeDid, relayDid);
    if (error) return { error };
    // The row lock also excludes new identity_chains FK inserts while checking
    // absence. Keep chain creation/credential registration quiesced throughout
    // the ceremony, including between the precheck and the actual announce.
    const identity = await tx`
      SELECT public_key, scope, subtype, key_roles, suspended_at
      FROM auth.identities WHERE id = ${nodeDid} FOR UPDATE
    `;
    if (!isSingleKeyNode(identity)) {
      return { error: 'FAIL: expected exactly one active, single-key node identity' };
    }
    const row = identity[0];
    // Do not ignore tombstoned chains or orphaned credentials: neither proves
    // that peers have no chain. This mirrors createAttestationEntry's lookup.
    const chains = await tx`SELECT did FROM auth.identity_chains WHERE did = ${nodeDid}`;
    const credentials = await tx`SELECT id FROM auth.credentials WHERE did = ${nodeDid} AND type = 'dfos'`;
    if (chains.length !== 0 || credentials.length !== 0) {
      return { error: 'FAIL: node has a DFOS chain or credential; stop and use reviewed chain-update tooling before rotation' };
    }
    if (checkOnly) return { status: 'checked' };
    if (row.public_key !== oldPublicKey && row.public_key !== newPublicKey) {
      return { error: 'FAIL: identity public key matches neither the rollback key nor the installed key' };
    }
    if (row.public_key === newPublicKey) return { status: 'unchanged' };
    const updated = await tx`
      UPDATE auth.identities SET public_key = ${newPublicKey}, updated_at = now()
      WHERE id = ${nodeDid} AND public_key = ${oldPublicKey}
      RETURNING id
    `;
    if (updated.length !== 1 || updated[0].id !== nodeDid) throw new Error('Unexpected update count');
    const readback = await tx`SELECT public_key FROM auth.identities WHERE id = ${nodeDid}`;
    if (readback.length !== 1 || readback[0].public_key !== newPublicKey) throw new Error('Read-back mismatch');
    return { status: 'updated' };
  });
}
