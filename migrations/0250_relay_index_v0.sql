-- owner: kernel
-- Additive, rebuildable hints over accepted signed relay state. No source rows
-- are changed. A missing cursor means replay from the beginning on worker ticks.
CREATE TABLE IF NOT EXISTS relay.relay_index_rows (
  kind text NOT NULL,
  key text COLLATE "C" NOT NULL,
  position integer NOT NULL DEFAULT 0,
  row jsonb NOT NULL,
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (kind, key, position)
);
COMMENT ON TABLE relay.relay_index_rows IS 'Rebuildable DFOS index/v0 hints; authority remains in signed relay source records.';
COMMENT ON COLUMN relay.relay_index_rows.kind IS 'Projection family: identity, content, credit, artifact, countersignature or operation.';
COMMENT ON COLUMN relay.relay_index_rows.key IS 'Natural DID, content ID or CID used for bytewise keyset pagination.';
COMMENT ON COLUMN relay.relay_index_rows.position IS 'Credit position within a content head; zero for other families.';
COMMENT ON COLUMN relay.relay_index_rows.row IS 'Upstream 0.55.0 projection row, without locally invented authority fields.';
COMMENT ON COLUMN relay.relay_index_rows.active IS 'Whether a credit position belongs to the current public head; superseded positions stay stored.';

CREATE TABLE IF NOT EXISTS relay.relay_index_memberships (
  kind text NOT NULL,
  subject text COLLATE "C" NOT NULL,
  value text COLLATE "C" NOT NULL,
  key_id text NOT NULL DEFAULT '',
  PRIMARY KEY (kind, subject, value, key_id)
);
COMMENT ON TABLE relay.relay_index_memberships IS 'Append-only proved identity keys, accepted operation signer keys and content signers.';
COMMENT ON COLUMN relay.relay_index_memberships.kind IS 'Membership family: identity-key, operation-key or content-signer.';
COMMENT ON COLUMN relay.relay_index_memberships.subject IS 'DID, operation CID or content ID whose accepted history proves this relationship.';
COMMENT ON COLUMN relay.relay_index_memberships.value IS 'Verbatim multibase public key or signer DID, never a normalized key.';
COMMENT ON COLUMN relay.relay_index_memberships.key_id IS 'Proved identity key ID; empty for operation keys and content signers.';

CREATE TABLE IF NOT EXISTS relay.relay_index_cursor (
  id text PRIMARY KEY DEFAULT 'singleton',
  cursor jsonb NOT NULL
);
COMMENT ON TABLE relay.relay_index_cursor IS 'Durable resumable index log position and bounded visibility sweep.';
COMMENT ON COLUMN relay.relay_index_cursor.id IS 'Singleton projection worker position.';
COMMENT ON COLUMN relay.relay_index_cursor.cursor IS 'Upstream logCursor CID and optional sweep scope/after; no row means cursor zero.';

CREATE INDEX IF NOT EXISTS idx_relay_index_active ON relay.relay_index_rows (kind, key, position) WHERE active;
CREATE INDEX IF NOT EXISTS idx_relay_index_fields ON relay.relay_index_rows USING gin (row jsonb_path_ops) WHERE active;
CREATE INDEX IF NOT EXISTS idx_relay_index_genesis ON relay.relay_index_rows (kind, ((row->>'genesisAt') COLLATE "C") DESC, key) WHERE active;
CREATE INDEX IF NOT EXISTS idx_relay_index_head ON relay.relay_index_rows (kind, ((row->>'headAt') COLLATE "C") DESC, key) WHERE active;
CREATE INDEX IF NOT EXISTS idx_relay_index_created ON relay.relay_index_rows (kind, ((row->>'createdAt') COLLATE "C") DESC, key) WHERE active;
CREATE INDEX IF NOT EXISTS idx_relay_index_ingested ON relay.relay_index_rows (kind, ((row->>'ingestedAt') COLLATE "C") DESC, key) WHERE active;
CREATE INDEX IF NOT EXISTS idx_relay_index_profile_anchor ON relay.relay_index_rows ((row->'profile'->>'anchor')) WHERE kind = 'identity';
CREATE INDEX IF NOT EXISTS idx_relay_index_document ON relay.relay_index_rows ((row->>'currentDocumentCID')) WHERE kind = 'content';
CREATE INDEX IF NOT EXISTS idx_relay_index_membership_value ON relay.relay_index_memberships (kind, value, subject);
CREATE INDEX IF NOT EXISTS idx_relay_credentials_index_created ON relay.relay_public_credentials (signed_created_at COLLATE "C" DESC, cid COLLATE "C") WHERE revoked_by IS NULL;
CREATE INDEX IF NOT EXISTS idx_relay_credentials_index_ingested ON relay.relay_public_credentials (ingested_at COLLATE "C" DESC, cid COLLATE "C") WHERE revoked_by IS NULL;
