-- owner: kernel
-- Speaker attribution is independent of the credential-owning billing principal.
ALTER TABLE usage.incurred ADD COLUMN IF NOT EXISTS speaker_did text;
ALTER TABLE usage.incurred ADD COLUMN IF NOT EXISTS key_source text;
ALTER TABLE usage.incurred ADD COLUMN IF NOT EXISTS speaker_reference_id text;
