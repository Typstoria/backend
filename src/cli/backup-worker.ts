import 'reflect-metadata';
import { runWorker } from '../infrastructure/jobs/run-worker';
import { BackupWorkerModule } from '../modules/backup/backup-worker.module';
import { BackupWorker } from '../modules/backup/backup-worker.service';
void runWorker(BackupWorkerModule, (app) => app.get(BackupWorker).poll()).catch(() => {
  process.stderr.write('Backup worker startup failed. Check PostgreSQL and configuration.\n');
  process.exitCode = 1;
});
