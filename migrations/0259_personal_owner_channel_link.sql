-- owner: kernel
ALTER TABLE auth.channel_link_tokens ADD COLUMN IF NOT EXISTS expected_owner_did text;
COMMENT ON COLUMN auth.channel_link_tokens.expected_owner_did IS 'Personal agent owner fixed at challenge mint; approval requires this effective human and the same live bot ownership. NULL retains app/org consent.';
