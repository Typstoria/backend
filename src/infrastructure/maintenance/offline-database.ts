import type { DataSource, QueryRunner } from 'typeorm';
import { MAINTENANCE_LOCK } from '../database/runtime-lease';

/** Excludes storage writers for the full maintenance/backup window, including filesystem work. */
export async function withOfflineDatabase<T>(
  db: DataSource,
  work: (runner: QueryRunner) => Promise<T>,
): Promise<T> {
  const runner = db.createQueryRunner();
  await runner.connect();
  let locked = false;
  try {
    const [lock]: { acquired: boolean }[] = await runner.query(
      'SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired',
      [MAINTENANCE_LOCK],
    );
    locked = !!lock?.acquired;
    if (!locked) throw new Error('Stop API and all workers before maintenance');
    const [peers]: { count: string }[] = await runner.query(
      "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND backend_type='client backend'",
    );
    if (Number(peers?.count))
      throw new Error('Other database clients are connected; stop them first');
    return await work(runner);
  } finally {
    if (locked && !runner.isReleased)
      await runner
        .query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [MAINTENANCE_LOCK])
        .catch(() => undefined);
    await runner.release();
  }
}
