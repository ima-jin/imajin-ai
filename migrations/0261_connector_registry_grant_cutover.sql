-- owner: kernel
-- Reconcile the former shadow snapshots before registry-only grant reads.
-- No credentials, ownership, lifecycle states, or historical rows are rewritten.
LOCK TABLE auth.channel_links IN SHARE MODE;
LOCK TABLE kernel.connectors IN SHARE ROW EXCLUSIVE MODE;

WITH known(provider) AS (
  VALUES ('mcp'), ('github'), ('discord'), ('anthropic'), ('gemini'), ('xai'),
    ('openai'), ('moonshot'), ('zai'), ('local'), ('openrouter'), ('gcp'),
    ('quickbooks'), ('google'), ('warp'), ('stripe'), ('typesafe'), ('tailscale')
), raw_scopes AS (
  SELECT l.did AS owner_did, k.provider, l.slot,
    s.value #>> '{}' AS scope
  FROM auth.channel_links l
  JOIN known k ON l.channel = k.provider
    AND l.app_did = 'did:imajin:' || k.provider || '-connector'
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(l.scopes) = 'array' THEN l.scopes ELSE '[]'::jsonb END
  ) s(value)
  WHERE l.status = 'active' AND jsonb_typeof(s.value) = 'string'
), purpose_scopes AS (
  SELECT owner_did, provider, slot, 'inference' AS purpose, scope FROM raw_scopes
  UNION ALL
  SELECT owner_did, provider, slot, 'billing', scope FROM raw_scopes
  WHERE provider IN ('anthropic', 'openai', 'warp', 'moonshot')
    AND scope = provider || ':billing'
), snapshots AS (
  SELECT owner_did, provider, purpose, slot,
    jsonb_agg(DISTINCT scope ORDER BY scope) AS scopes
  FROM purpose_scopes
  GROUP BY owner_did, provider, purpose, slot
), installations AS (
  -- Include active registrations with no surviving grants to clear stale scopes.
  SELECT c.owner_did, c.provider, c.purpose, c.slot
  FROM kernel.connectors c JOIN known k ON c.provider = k.provider
  WHERE c.channel = k.provider
    AND c.connector_did = 'did:imajin:' || k.provider || '-connector'
    AND c.status = 'active' AND c.upstream_binding IS NULL
  UNION
  SELECT owner_did, provider, purpose, slot FROM snapshots
)
INSERT INTO kernel.connectors AS current (
  id, owner_did, provider, purpose, slot, label, channel, connector_did,
  scopes, status, created_at, updated_at
)
SELECT
  'conn_' || substr(encode(sha256(convert_to(
    i.owner_did || '|' || i.provider
      || CASE WHEN i.purpose = 'inference' THEN '' ELSE '|' || i.purpose END
      || CASE WHEN i.slot = 'primary' THEN '' ELSE '|' || i.slot END,
    'UTF8'
  )), 'hex'), 1, 24),
  i.owner_did, i.provider, i.purpose, i.slot, i.slot, i.provider,
  'did:imajin:' || i.provider || '-connector',
  COALESCE(s.scopes, '[]'::jsonb), 'active', now(), now()
FROM installations i
LEFT JOIN snapshots s USING (owner_did, provider, purpose, slot)
ON CONFLICT (owner_did, provider, purpose, slot) DO UPDATE
SET scopes = EXCLUDED.scopes, updated_at = EXCLUDED.updated_at
WHERE current.status = 'active' AND current.upstream_binding IS NULL
  AND current.channel = EXCLUDED.channel
  AND current.connector_did = EXCLUDED.connector_did
  AND current.scopes IS DISTINCT FROM EXCLUDED.scopes;
