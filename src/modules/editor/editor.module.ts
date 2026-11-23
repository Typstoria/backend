import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { FilesModule } from '../files/files.module';
import { CompilationModule } from '../compilation/compilation.module';
import { EditorService } from './editor.service';
import { EditorController } from './editor.controller';
import { EditorWebSocket } from './editor-websocket';
@Module({
  imports: [ProjectsModule, FilesModule, CompilationModule],
  providers: [EditorService, EditorWebSocket],
  controllers: [EditorController],
  exports: [EditorService],
})
export class EditorModule {}
