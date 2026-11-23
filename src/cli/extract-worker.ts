import 'reflect-metadata';
import { runWorker } from '../infrastructure/jobs/run-worker';
import { ExtractWorkerModule } from '../modules/context/extract-worker.module';
import { ExtractWorker } from '../modules/context/extract-worker.service';
void runWorker(ExtractWorkerModule, (app) => app.get(ExtractWorker).process()).catch(() => {
  process.stderr.write('Extraction worker startup failed. Check PostgreSQL and configuration.\n');
  process.exitCode = 1;
});
