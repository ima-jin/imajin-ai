/** Public-only CLI output. Secret-bearing module/DB/provider failures never escape. */
export async function runNodeGenesisCommand(mode: 'repair' | 'bootstrap'): Promise<void> {
  try {
    if (process.argv.length !== 2) throw new Error('Arguments are not accepted');
    // Dynamic imports preserve the explicit environment-before-database boundary.
    const result = mode === 'repair'
      ? await (await import('../../apps/kernel/src/lib/auth/node-genesis')).repairNodeGenesis()
      : await (await import('../../apps/kernel/src/lib/auth/bootstrap-node')).bootstrapNodeIdentity({
        name: process.env.NODE_NAME, operatorDid: process.env.NODE_OPERATOR_DID,
      });
    console.log(JSON.stringify(result));
    if (result.status === 'created' && !result.relayAccepted) {
      console.error('Genesis retained; relay delivery failed. Replay the retained signed log per the recovery runbook. Do not mint again.');
      process.exitCode = 1;
    }
  } catch {
    console.error('Node genesis command refused or failed. Check configuration and the recovery runbook; no key material was exported.');
    process.exitCode = 1;
  } finally {
    try {
      if (process.env.DATABASE_URL) {
        const { getClient } = await import('../../apps/kernel/src/db');
        await getClient().end({ timeout: 5 });
      }
    } catch {
      console.error('Node genesis database shutdown failed.');
      process.exitCode = 1;
    }
  }
}
