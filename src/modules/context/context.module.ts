import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { FilesModule } from '../files/files.module';
import { ContextController } from './context.controller';
import { ContextService } from './context.service';
@Module({
  imports: [ProjectsModule, FilesModule],
  controllers: [ContextController],
  providers: [ContextService],
  exports: [ContextService],
})
export class ContextModule {}
