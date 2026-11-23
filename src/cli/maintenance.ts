import 'reflect-metadata';
import 'dotenv/config';
import { validateWorkerEnvironment } from '../config/environment';
import db from '../infrastructure/database/data-source';
import { maintain } from '../infrastructure/maintenance/maintenance';

async function main() {
  if (process.argv.slice(2).some((arg) => arg !== '--apply'))
    throw new Error('Only --apply is supported; default is dry run');
  const config = validateWorkerEnvironment(process.env);
  await db.initialize();
  try {
    if (await db.showMigrations()) throw new Error('Apply database migrations first');
    console.log(
      JSON.stringify(await maintain(db, config, process.argv.includes('--apply')), null, 2),
    );
  } finally {
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  // No raw SQL, connection strings or storage paths in operator errors.
  const message =
    error instanceof Error &&
    /^(Stop API|Other database|Only --apply|Apply database)/.test(error.message)
      ? error.message
      : 'Maintenance failed; check database availability, storage permissions and configuration';
  process.stderr.write(message + '\n');
  process.exitCode = 1;
});
