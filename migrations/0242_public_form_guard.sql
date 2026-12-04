-- owner: kernel
ALTER TABLE www.alpha_submissions
  ADD COLUMN IF NOT EXISTS status varchar(20) NOT NULL DEFAULT 'ok';
DO $$ BEGIN
  ALTER TABLE www.alpha_submissions ADD CONSTRAINT alpha_submissions_status_check
    CHECK (status IN ('ok', 'suspected_spam'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
CREATE INDEX IF NOT EXISTS idx_alpha_submissions_status_created
  ON www.alpha_submissions(status, created_at, id);

-- Shared across every process, IP and public intake surface. No IP or email stored.
CREATE TABLE IF NOT EXISTS www.form_burst_buckets (
  key varchar(80) PRIMARY KEY,
  attempts integer NOT NULL DEFAULT 1,
  started_at timestamptz NOT NULL DEFAULT now()
);

-- Quarantine does not create a contact, subscription, identity or notification.
CREATE TABLE IF NOT EXISTS www.public_form_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope varchar(40) NOT NULL,
  status varchar(20) NOT NULL CHECK (status IN ('ok', 'suspected_spam')),
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
