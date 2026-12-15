-- owner: kernel
-- Retain legacy NULL bindings: an employee cannot be inferred from the org.
-- New organization provisions require an active human member in the provisioner.
ALTER TABLE auth.agent_provisions
  ADD COLUMN IF NOT EXISTS employee_did text;

CREATE INDEX IF NOT EXISTS idx_agent_provisions_employee_did
  ON auth.agent_provisions (employee_did);
