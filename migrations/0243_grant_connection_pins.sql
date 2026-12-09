-- owner: kernel
-- Optional provider -> slot constraints; NULL preserves existing grant behavior.
ALTER TABLE auth.delegation_grants
  ADD COLUMN IF NOT EXISTS connection_pins jsonb;
