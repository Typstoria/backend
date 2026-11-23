import { BackupModule } from './modules/backup/backup.module';
import { EditorModule } from './modules/editor/editor.module';
import { TemplatesModule } from './modules/templates/templates.module';
import { TransferModule } from './modules/transfer/transfer.module';
import { ContextModule } from './modules/context/context.module';
import { McpModule } from './modules/mcp/mcp.module';
import { AccessModule } from './modules/access/access.module';
import { ProposalsModule } from './modules/proposals/proposals.module';
import { Module } from '@nestjs/common';
import { HealthModule } from './modules/health/health.module';
import { IdentityModule } from './modules/identity/identity.module';
import { ProjectsModule } from './modules/projects/projects.module';
import { HistoryModule } from './modules/history/history.module';
import { CompilationModule } from './modules/compilation/compilation.module';

/** The same HTTP graph is scanned by the offline exporter without runtime configuration. */
@Module({
  imports: [
    BackupModule,
    EditorModule,
    TemplatesModule,
    TransferModule,
    ContextModule,
    AccessModule,
    McpModule,
    HealthModule,
    IdentityModule,
    ProjectsModule,
    HistoryModule,
    CompilationModule,
    ProposalsModule,
  ],
})
export class ApiModule {}
