import postgres from 'postgres';

/** Never borrow the application pool: recovery must work when it is exhausted. */
export function createReaperClient(url: string) {
  const connection = { application_name: `kernel:reaper:${process.pid}`, statement_timeout: 5000 };
  const client = postgres(url, {
    max: 1,
    prepare: false,
    connect_timeout: 5,
    idle_timeout: 5,
    connection,
  });
  Object.assign(client.options.connection, connection);
  return client;
}
