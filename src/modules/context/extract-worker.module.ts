import { Module } from '@nestjs/common';
import { ConfigurationModule } from '../../config/configuration.module';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { FilesModule } from '../files/files.module';
import { ExtractWorker } from './extract-worker.service';
@Module({
  imports: [ConfigurationModule.forRoot('worker'), DatabaseModule, FilesModule],
  providers: [ExtractWorker],
})
export class ExtractWorkerModule {}
