-- owner: kernel
-- Retain signed, redaction-safe mail audit intents. Never queue email delivery.
CREATE TABLE IF NOT EXISTS kernel.mail_audit_outbox (
  id text PRIMARY KEY,
  attestation jsonb NOT NULL,
  delivered_at timestamptz,
  chained_at timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_mail_audit_pending
  ON kernel.mail_audit_outbox(next_attempt_at)
  WHERE delivered_at IS NOT NULL AND chained_at IS NULL;
