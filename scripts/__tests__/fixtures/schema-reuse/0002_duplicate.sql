ALTER TABLE kernel.records ADD COLUMN IF NOT EXISTS owner_id text REFERENCES auth.identities(did);
CREATE UNIQUE INDEX records_actor_copy ON kernel.records (actor_did) WHERE actor_did IS NOT NULL;
ALTER TYPE kernel.record_state ADD VALUE IF NOT EXISTS 'pending_review';
