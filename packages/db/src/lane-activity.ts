import { createReaperClient } from './reaper-client';
import { queryFingerprint } from './lane-observer';

export const KERNEL_ACTIVITY_SQL = `
  SELECT pid, application_name, state, wait_event_type, wait_event,
    EXTRACT(EPOCH FROM (clock_timestamp() - query_start)) * 1000 AS hold_ms,
    query
  FROM pg_stat_activity
  WHERE datname = current_database() AND usename = current_user
    AND application_name LIKE 'kernel:%' AND pid <> pg_backend_pid()
  ORDER BY query_start ASC NULLS LAST LIMIT 10
`;

/** Independent, short-lived diagnostic socket; never queues behind the incident. */
export async function sampleKernelActivity(url: string): Promise<object[]> {
  const client = createReaperClient(url);
  try {
    const rows = await client.unsafe(KERNEL_ACTIVITY_SQL);
    return rows.map(row => ({
      pid: row.pid, applicationName: row.application_name, state: row.state,
      waitEventType: row.wait_event_type, waitEvent: row.wait_event,
      holdMs: Number(row.hold_ms), fingerprint: queryFingerprint(String(row.query)),
    }));
  } finally { await client.end({ timeout: 1 }); }
}
