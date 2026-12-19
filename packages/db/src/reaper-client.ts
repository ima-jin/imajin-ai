import postgres from 'postgres';

/** Never borrow the application pool: recovery must work when it is exhausted. */
export function createReaperClient(url: string) {
  return postgres(url, {
    max: 1,
    prepare: false,
    connect_timeout: 5,
    idle_timeout: 5,
    connection: { application_name: 'imajin-db-reaper', statement_timeout: 5000 },
  });
}
