import { PreviewProcessor } from './application/preview-processor.service';
import { Module } from '@nestjs/common';
import { AppConfigService } from '../../config/app-config.service';
import { FilesModule } from '../files/files.module';
import { ProjectsModule } from '../projects/projects.module';
import { CompilationsService } from './application/compilations.service';
import { CompileProcessor } from './application/compile-processor.service';
import { TypstRunner } from './domain/compilation';
import { CompilationsController } from './http/compilations.controller';
import { SandboxTypstRunner } from './infrastructure/sandbox-typst-runner';
import { DockerTypstSandbox } from './infrastructure/docker-typst-sandbox';
import { LinuxTypstSandbox } from './infrastructure/linux-typst-sandbox';
import { CompilerCatalogController } from './http/compiler-catalog.controller';

@Module({
  imports: [FilesModule, ProjectsModule],
  providers: [
    CompilationsService,
    CompileProcessor,
    PreviewProcessor,
    {
      provide: TypstRunner,
      useFactory: (config: AppConfigService) =>
        new SandboxTypstRunner(
          config,
          config.typstRunner === 'docker'
            ? new DockerTypstSandbox(config)
            : new LinuxTypstSandbox(config),
        ),
      inject: [AppConfigService],
    },
  ],
  controllers: [CompilationsController, CompilerCatalogController],
  exports: [CompilationsService],
})
export class CompilationModule {}
