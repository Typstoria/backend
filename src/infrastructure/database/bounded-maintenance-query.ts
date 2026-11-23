import type { Client, QueryConfig } from 'pg';
import type { QueryRunner } from 'typeorm';

/** Bulk cascades/constraint checks need a bounded deadline longer than ordinary CRUD. */
export async function boundedMaintenanceQuery(
  runner: QueryRunner,
  text: string,
  values: unknown[] = [],
) {
  if (!runner.isTransactionActive) throw new Error('Bulk database work requires a transaction');
  const client: Client = await runner.connect();
  // Cancel on the server first, so a client timeout never leaves an unobserved cascade running.
  await client.query("SET LOCAL statement_timeout='55s'");
  const query: QueryConfig & { query_timeout: number } = { text, values, query_timeout: 60000 };
  return client.query(query);
}
