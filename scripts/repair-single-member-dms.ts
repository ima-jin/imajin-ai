/**
 * Run with the kernel's normal credential/bootstrap environment loaded:
 * pnpm exec tsx --tsconfig apps/kernel/tsconfig.json scripts/repair-single-member-dms.ts
 * Adds only the missing member and pod link for matching single-member DMs.
 * No historical notifications are emitted; repeat runs are safe.
 */
import { repairSingleMemberDms } from '../apps/kernel/src/lib/chat/repair-dm-membership';

repairSingleMemberDms().then(repaired => {
  console.info(`Repaired ${repaired} single-member DM conversations`);
  process.exit(0);
}).catch(() => {
  console.error('DM membership repair failed; uncommitted changes were rolled back');
  process.exit(1);
});
