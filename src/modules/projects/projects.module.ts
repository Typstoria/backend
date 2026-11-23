import { AnnotationsModule } from '../annotations/annotations.module';
import { IdentityModule } from '../identity/identity.module';
import { ProjectEvents } from './application/project-events.service';
import { ProjectEventsController } from './http/project-events.controller';
import { Module } from '@nestjs/common';
import { FilesModule } from '../files/files.module';
import { ProjectsController } from './http/projects.controller';
import { ProjectsService } from './application/projects.service';
import { ProjectChangesService } from './application/project-changes.service';
import { ProjectUploadsService } from './application/project-uploads.service';
import { ProjectResourcesController } from './http/project-resources.controller';

@Module({
  imports: [AnnotationsModule, FilesModule, IdentityModule],
  controllers: [ProjectsController, ProjectResourcesController, ProjectEventsController],
  providers: [ProjectsService, ProjectChangesService, ProjectUploadsService, ProjectEvents],
  exports: [ProjectsService, ProjectUploadsService],
})
export class ProjectsModule {}
