CREATE TABLE auth.identities (did text PRIMARY KEY);
COMMENT ON TABLE auth.identities IS 'Registered principals.';
CREATE TABLE kernel.records (
  id uuid PRIMARY KEY,
  actor_did text NOT NULL REFERENCES auth.identities(did),
  metadata jsonb,
  amount numeric(12, 2) DEFAULT 0,
  label character varying(80)
);
COMMENT ON COLUMN kernel.records.actor_did IS 'Acting principal, not necessarily the signer.';
CREATE UNIQUE INDEX records_actor ON kernel.records (actor_did) WHERE actor_did IS NOT NULL;
CREATE TABLE kernel.record (reference bytea);
CREATE TYPE kernel.record_state AS ENUM ('pending', 'done');
