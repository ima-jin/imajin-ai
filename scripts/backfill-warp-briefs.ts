/**
 * Metadata-only Warp brief filing. Run from repo root with the target database
 * environment explicitly loaded; this script never loads an env file itself.
 *
 * pnpm exec tsx --tsconfig apps/kernel/tsconfig.json scripts/backfill-warp-briefs.ts --dry-run
 * pnpm exec tsx --tsconfig apps/kernel/tsconfig.json scripts/backfill-warp-briefs.ts --apply
 *
 * Dry-run is the default and writes nothing. Apply is idempotent. Immutable
 * assets retain their legacy filename because media forbids renaming them.
 */
async function main() {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== '--dry-run' && arg !== '--apply') || args.length > 1) {
    throw new Error('Usage: backfill-warp-briefs.ts [--dry-run|--apply]');
  }
  const dryRun = !args.includes('--apply');
  const { getClient } = await import('../apps/kernel/src/db');
  try {
    const { backfillWarpBriefs } = await import('../apps/kernel/src/lib/warp/brief-backfill');
    const result = await backfillWarpBriefs({ dryRun });
    console.log(JSON.stringify({ dryRun, ...result }));
  } finally {
    await getClient().end();
  }
}

main().catch(() => {
  // Errors may carry database credentials or private file paths. Do not print them.
  console.error('Brief backfill failed; verify database access, arguments and brief storage availability.');
  process.exitCode = 1;
});
