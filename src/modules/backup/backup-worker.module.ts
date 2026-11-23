import { Module } from '@nestjs/common';
import { ConfigurationModule } from '../../config/configuration.module';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { BackupModule } from './backup.module';
@Module({ imports: [ConfigurationModule.forRoot('worker'), DatabaseModule, BackupModule] })
export class BackupWorkerModule {}
