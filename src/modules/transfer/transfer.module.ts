import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { FilesModule } from '../files/files.module';
import { TransferService } from './transfer.service';
import { TransferController } from './transfer.controller';
@Module({
  imports: [ProjectsModule, FilesModule],
  providers: [TransferService],
  controllers: [TransferController],
  exports: [TransferService],
})
export class TransferModule {}
