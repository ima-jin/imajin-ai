import { randomUUID } from 'node:crypto';

export const ORG_CONNECTOR_SLOT_MIGRATION = '0263_org_connector_single_slot.sql';

/** Only connection/grant metadata is selected; custody tables and vault are never accessed. */
export async function repairOrgConnectorSlots(tx, prepareAttestation, { dryRun = false } = {}) {
  await tx.unsafe('LOCK TABLE auth.identities IN SHARE MODE');
  await tx.unsafe('LOCK TABLE kernel.connectors, kernel.org_connection_member_grants IN SHARE ROW EXCLUSIVE MODE');
  const candidates = await tx.unsafe(`
    SELECT c.id, c.owner_did, c.provider, c.slot, c.loaded_at,
      count(g.id)::int AS grant_count
    FROM kernel.connectors c
    JOIN auth.identities i ON i.id = c.owner_did AND i.scope IN ('business', 'community', 'family')
    LEFT JOIN kernel.org_connection_member_grants g ON g.connection_id = c.id
      AND g.org_did = c.owner_did AND g.provider = c.provider AND g.revoked_at IS NULL
    WHERE c.status = 'active' AND c.sealed_key_field IS NOT NULL
    GROUP BY c.id
    ORDER BY c.owner_did, c.provider, c.slot, grant_count DESC, c.loaded_at DESC NULLS LAST
  `);
  const plan = repairPlan(candidates);
  const summary = plan.map(({ survivor, duplicates }) => ({
    orgDid: survivor.owner_did, provider: survivor.provider, slot: survivor.slot,
    survivorId: survivor.id, revokedIds: duplicates.map(row => row.id),
  }));
  if (!dryRun) {
    for (const { survivor, duplicates } of plan) {
      for (const duplicate of duplicates) {
        await repointDuplicateGrants(tx, prepareAttestation, survivor, duplicate);
        await record(tx, prepareAttestation, survivor, {
          action: 'duplicate-revoked', connectionId: duplicate.id, survivorId: survivor.id,
        });
        await tx.unsafe(`
          UPDATE kernel.connectors SET status = 'revoked', revoked_at = now(), updated_at = now() WHERE id = $1
        `, [duplicate.id]);
      }
    }
  }
  return summary;
}

function repairPlan(candidates) {
  const groups = Map.groupBy(candidates, row => JSON.stringify([row.owner_did, row.provider, row.slot]));
  const plan = [];
  for (const rows of groups.values()) {
    if (rows.length < 2) continue;
    const [survivor, next] = rows;
    if (survivor.grant_count === next.grant_count
      && String(survivor.loaded_at) === String(next.loaded_at)) {
      throw new Error('Org connector survivor is ambiguous: equal grant counts and loaded_at; operator decision required');
    }
    plan.push({ survivor, duplicates: rows.slice(1) });
  }
  return plan;
}

async function repointDuplicateGrants(tx, prepareAttestation, survivor, duplicate) {
  const grants = await tx.unsafe(`
    SELECT id, member_did FROM kernel.org_connection_member_grants
    WHERE connection_id = $1 AND org_did = $2 AND provider = $3 AND revoked_at IS NULL
  `, [duplicate.id, survivor.owner_did, survivor.provider]);
  for (const grant of grants) {
    // Retain the original binding. Regrant only if this member lacks a surviving binding.
    const [existing] = await tx.unsafe(`
      SELECT id FROM kernel.org_connection_member_grants
      WHERE connection_id = $1 AND org_did = $2 AND member_did = $3 AND revoked_at IS NULL
    `, [survivor.id, survivor.owner_did, grant.member_did]);
    const targetGrantId = existing?.id ?? `ocg_${randomUUID()}`;
    const evidence = await record(tx, prepareAttestation, survivor, {
      action: 'grant-repointed', memberDid: grant.member_did, grantId: grant.id,
      previousConnectionId: duplicate.id, connectionId: survivor.id, targetGrantId,
    });
    await tx.unsafe(`
      UPDATE kernel.org_connection_member_grants
      SET revoked_at = now(), revoked_by_did = $2, revocation_reason = $3 WHERE id = $1
    `, [grant.id, evidence.issuerDid, 'Same-slot duplicate migrated to surviving connection']);
    if (!existing) await tx.unsafe(`
      INSERT INTO kernel.org_connection_member_grants
        (id, org_did, member_did, connection_id, provider, granted_by_did)
      VALUES ($1, $2, $3, $4, $5, $6)
    `, [targetGrantId, survivor.owner_did, grant.member_did, survivor.id, survivor.provider, evidence.issuerDid]);
  }
}

async function record(tx, prepare, survivor, change) {
  const eventId = `oce_${randomUUID()}`;
  const payload = {
    migration: ORG_CONNECTOR_SLOT_MIGRATION, eventId,
    orgDid: survivor.owner_did, provider: survivor.provider, slot: survivor.slot, ...change,
  };
  const evidence = await prepare({
    subjectDid: change.memberDid ?? survivor.owner_did, type: 'connector.org-held',
    contextId: survivor.owner_did, contextType: 'org-connections', payload,
  });
  await tx.unsafe(`
    INSERT INTO auth.attestations
      (id, issuer_did, subject_did, type, context_id, context_type, payload, signature, issued_at, attestation_status)
    VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, NULL)
  `, [evidence.id, evidence.issuerDid, evidence.subjectDid, evidence.type, evidence.contextId,
    evidence.contextType, JSON.stringify(evidence.payload), evidence.signature, evidence.issuedAt]);
  await tx.unsafe(`
    INSERT INTO kernel.org_connection_events
      (id, org_did, member_did, connection_id, provider, actor_did, action, reason, attestation_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
  `, [eventId, survivor.owner_did, change.memberDid ?? null, change.connectionId, survivor.provider,
    evidence.issuerDid, change.action, 'Same-slot duplicate migration', evidence.id]);
  return evidence;
}
