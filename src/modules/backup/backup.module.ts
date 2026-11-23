import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { TransferModule } from '../transfer/transfer.module';
import { GithubApi } from './github-api';
import { GithubConnections } from './github-connections.service';
import { BackupService } from './backup.service';
import { BackupWorker } from './backup-worker.service';
import { BackupController, GithubController, GithubWebhookController } from './backup.controller';
@Module({
  imports: [ProjectsModule, TransferModule],
  providers: [GithubApi, GithubConnections, BackupService, BackupWorker],
  controllers: [GithubController, GithubWebhookController, BackupController],
  exports: [BackupWorker],
})
export class BackupModule {}
