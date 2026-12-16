-- owner: kernel
-- Retained signed claims; pending/uncertain SMTP attempts must never be reclaimed
-- automatically because the provider does not offer idempotent delivery.
CREATE TABLE IF NOT EXISTS notify.email_attempts (
  id text PRIMARY KEY,
  notification_id text NOT NULL,
  recipient_did text NOT NULL,
  from_did text NOT NULL,
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'sent', 'failed', 'uncertain')),
  claim_attestation jsonb NOT NULL,
  outcome_attestation jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_notify_email_attempts_pair
  ON notify.email_attempts (recipient_did, from_did);
