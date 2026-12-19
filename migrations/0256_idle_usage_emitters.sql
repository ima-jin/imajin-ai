-- owner: kernel
-- Inventory only: neither reader is deployed. Do not overwrite an installation
-- that has already been registered (including active or revoked registrations).
-- Reuse the operator's existing Warp registry owner when present; fresh nodes
-- use the same platform principal as the baseline inference emitter.
INSERT INTO usage.emitters (source, reader, issuer_did, cadence, config, status)
SELECT idle.source, 'tail-jsonl',
  COALESCE(
    (SELECT issuer_did FROM usage.emitters WHERE source = 'adapter:warp'),
    (SELECT issuer_did FROM usage.emitters WHERE source = 'inference-passthrough'),
    'did:imajin:platform'
  ),
  'periodic',
  jsonb_build_object('package', idle.package, 'dormantReason', idle.reason,
    'trackingIssue', 'https://github.com/ima-jin/imajin-ai/issues/3140'),
  'dormant'
FROM (VALUES
  ('adapter:claude-code', 'packages/usage-emitter-claude-code',
    'No installed reader; enable the user timer only on a host running Claude Code.'),
  ('harness:nanoclaw', 'packages/nanoclaw-imajin-channel/src/usage-emitter',
    'Hosted runtime and per-instance inference accounting await #3113/#3118.')
) AS idle(source, package, reason)
ON CONFLICT (source) DO NOTHING;
