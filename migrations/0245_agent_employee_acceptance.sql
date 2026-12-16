-- owner: kernel
-- Retain legacy/self bindings; only new third-party assignments start pending.
ALTER TABLE auth.agent_provisions
  ADD COLUMN IF NOT EXISTS binding_status text NOT NULL DEFAULT 'accepted',
  ADD COLUMN IF NOT EXISTS binding_version integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS provisioner_did text;
