-- owner: kernel
-- The migrate.mjs signing hook repairs duplicates in THIS transaction first.
-- Direct SQL execution refuses unrepaired data rather than making unsigned changes.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM kernel.connectors c
    JOIN auth.identities i ON i.id = c.owner_did
    WHERE i.scope IN ('business', 'community', 'family') AND c.status = 'active'
      AND c.sealed_key_field IS NOT NULL
    GROUP BY c.owner_did, c.provider, c.slot HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Run 0263 through scripts/migrate.mjs for attested org connector repair';
  END IF;
END $$;

-- Legacy org rows may lack load provenance. Scope comes from identity metadata,
-- not field names, DID spelling, or caller-supplied provenance.
CREATE OR REPLACE FUNCTION kernel.enforce_org_connector_slot() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'active' AND NEW.sealed_key_field IS NOT NULL AND EXISTS (
    SELECT 1 FROM auth.identities WHERE id = NEW.owner_did
      AND scope IN ('business', 'community', 'family')
  ) THEN
    -- Trigger reads must refresh their snapshot after waiting for the slot lock.
    -- Fail closed rather than admit stale-snapshot writes under repeatable read.
    IF current_setting('transaction_isolation') = 'repeatable read' THEN
      RAISE EXCEPTION 'Org connector writes require read committed or serializable isolation' USING ERRCODE = '40001';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('org-held-connection:' || NEW.owner_did, 0));
    IF EXISTS (
      SELECT 1 FROM kernel.connectors c WHERE c.owner_did = NEW.owner_did
        AND c.provider = NEW.provider AND c.slot = NEW.slot
        AND c.status = 'active' AND c.sealed_key_field IS NOT NULL AND c.id <> NEW.id
    ) THEN
      RAISE EXCEPTION 'Organization connector slot occupied' USING ERRCODE = '23505';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE TRIGGER org_connector_single_slot
  BEFORE INSERT OR UPDATE OF owner_did, provider, slot, status, sealed_key_field ON kernel.connectors
  FOR EACH ROW EXECUTE FUNCTION kernel.enforce_org_connector_slot();
