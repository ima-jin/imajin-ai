-- owner: kernel
ALTER TABLE kernel.connectors ADD COLUMN IF NOT EXISTS account_login text;
ALTER TABLE kernel.connectors ADD COLUMN IF NOT EXISTS installation_id text;
COMMENT ON COLUMN kernel.connectors.account_login IS 'Non-secret provider account login captured server-side when connecting.';
COMMENT ON COLUMN kernel.connectors.installation_id IS 'Non-secret provider installation ID for distinguishing connected App installations.';
