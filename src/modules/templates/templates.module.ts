import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { FilesModule } from '../files/files.module';
import { TransferModule } from '../transfer/transfer.module';
import { TemplatesService } from './templates.service';
import {
  SystemTemplatesController,
  TemplatesController,
  SharedTemplatesController,
} from './templates.controller';
@Module({
  imports: [ProjectsModule, FilesModule, TransferModule],
  providers: [TemplatesService],
  controllers: [SystemTemplatesController, TemplatesController, SharedTemplatesController],
})
export class TemplatesModule {}
