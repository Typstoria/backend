import { PaginationQueryDto } from '../../common/http/pagination-query.dto';
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Post,
  Param,
  Put,
  Query,
  Req,
  Res,
  UseInterceptors,
  BadRequestException,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOkResponse,
  ApiParam,
  ApiPropertyOptional,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { IsBoolean } from 'class-validator';
import { Transform } from 'class-transformer';
import { IdParam } from '../../common/ids/parse-id.pipe';
import { entityIdSchema } from '../../common/http/entity-id-schema';
import type { ContextRequest } from '../../common/http/request-context';
import type { AuthRequest } from '../identity/http/auth-request';
import { Public } from '../identity/http/auth-policy';
import { NoStoreInterceptor } from '../identity/http/no-store.interceptor';
import { GithubConnections } from './github-connections.service';
import { BackupService } from './backup.service';
import {
  BackupContentsDto,
  BackupRunDto,
  BackupRunListDto,
  BackupTargetDto,
  ConfigureBackupDto,
  ConnectGithubDto,
  CreateBackupRunDto,
  GithubBranchesDto,
  GithubConnectionDto,
  GithubRepositoriesDto,
  GithubRepositoriesQueryDto,
  GithubStartDto,
} from './backup.dto';
class BackupContentsQueryDto {
  @ApiPropertyOptional({ type: Boolean, default: false })
  @Transform(({ value }: { value: unknown }) =>
    value === 'true' ? true : value === 'false' ? false : value,
  )
  @IsBoolean()
  includeContext = false;
  @ApiPropertyOptional({ type: Boolean, default: false })
  @Transform(({ value }: { value: unknown }) =>
    value === 'true' ? true : value === 'false' ? false : value,
  )
  @IsBoolean()
  includeAnnotations = false;
}
@ApiTags('GitHub connection')
@ApiBearerAuth('bearer')
@UseInterceptors(NoStoreInterceptor)
@Controller('integrations/github')
export class GithubController {
  constructor(private readonly connections: GithubConnections) {}
  /** Start a web-session-bound GitHub App installation/authorization flow. */
  @Get('install-url')
  start(@Req() req: AuthRequest): Promise<GithubStartDto> {
    return this.connections.start(req.actor!);
  }
  /** Complete OAuth and prove this GitHub user can access the selected installation. OAuth codes/states are one-use. */
  @Post('connect')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  connect(
    @Body() input: ConnectGithubDto,
    @Req() req: AuthRequest & ContextRequest,
  ): Promise<GithubConnectionDto> {
    return this.connections.connect(req.actor!, input, req.requestId!);
  }
  /** Read connection metadata. Tokens and app keys are never returned. */
  @Get()
  get(@Req() req: AuthRequest): Promise<GithubConnectionDto> {
    return this.connections.get(req.actor!);
  }
  /** List repositories for which both the installation and the connected user permit writes. */
  @Get('repositories')
  repositories(
    @Query() input: GithubRepositoriesQueryDto,
    @Req() req: AuthRequest,
  ): Promise<GithubRepositoriesDto> {
    return this.connections.repositories(req.actor!, input.page);
  }
  /** List branches in a repository available to this installation and user. */
  @Get('repositories/:repositoryId/branches')
  branches(
    @Param('repositoryId') repositoryId: string,
    @Query() input: GithubRepositoriesQueryDto,
    @Req() req: AuthRequest,
  ): Promise<GithubBranchesDto> {
    return this.connections.branches(req.actor!, repositoryId, input.page);
  }
  /** Disconnect locally and stop future backups; existing GitHub history is retained. */
  @Delete()
  @HttpCode(204)
  disconnect(@Req() req: AuthRequest & ContextRequest): Promise<void> {
    return this.connections.disconnect(req.actor!, req.requestId!);
  }
}
@ApiTags('GitHub webhook')
@Controller('integrations/github')
export class GithubWebhookController {
  constructor(private readonly connections: GithubConnections) {}
  /** GitHub App webhook. Requires HMAC SHA-256 over the exact raw JSON bytes; no browser credentials. */
  @Post('webhook')
  @Public()
  @HttpCode(204)
  @ApiHeader({ name: 'X-Hub-Signature-256', required: true })
  @ApiHeader({ name: 'X-GitHub-Event', required: true })
  async webhook(
    @Req() req: ContextRequest,
    @Headers('x-hub-signature-256') signature: string | undefined,
    @Headers('x-github-event') event: string | undefined,
  ): Promise<void> {
    if (!Buffer.isBuffer(req.body))
      throw new BadRequestException('Expected raw application/json webhook');
    await this.connections.webhook(req.body, signature, event);
  }
}
@ApiTags('GitHub backup')
@ApiBearerAuth('bearer')
@ApiParam({ name: 'projectId', schema: entityIdSchema })
@UseInterceptors(NoStoreInterceptor)
@Controller('projects/:projectId/backup')
export class BackupController {
  constructor(private readonly backups: BackupService) {}
  /** Preview files, materials and annotation count before enabling backup. */
  @Get('contents')
  contents(
    @IdParam('projectId') projectId: number,
    @Query() input: BackupContentsQueryDto,
    @Req() req: AuthRequest,
  ): Promise<BackupContentsDto> {
    return this.backups.contents(
      req.actor!,
      projectId,
      input.includeContext,
      input.includeAnnotations,
    );
  }
  /** Read the current backup series and last successfully published commit. */
  @Get()
  @ApiOkResponse({ schema: { allOf: [{ $ref: getSchemaPath(BackupTargetDto) }], nullable: true } })
  async get(
    @IdParam('projectId') projectId: number,
    @Req() req: AuthRequest,
    @Res() response: Response,
  ): Promise<void> {
    response.json(await this.backups.get(req.actor!, projectId));
  }
  /** Configure backup in a project directory on an existing branch or at the root of a new dedicated branch. */
  @Put()
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  configure(
    @IdParam('projectId') projectId: number,
    @Body() input: ConfigureBackupDto,
    @Req() req: AuthRequest & ContextRequest,
  ): Promise<BackupTargetDto> {
    return this.backups.configure(req.actor!, projectId, input, req.requestId!);
  }
  /** Disable future writes while retaining configuration and remote history. */
  @Delete()
  @HttpCode(204)
  disable(
    @IdParam('projectId') projectId: number,
    @Req() req: AuthRequest & ContextRequest,
  ): Promise<void> {
    return this.backups.disable(req.actor!, projectId, req.requestId!);
  }
  /** Queue a selected accepted revision within this backup series; repeated calls with unchanged contents return the same run. The worker also discovers accepted revisions automatically. */
  @Post('runs')
  @HttpCode(202)
  createRun(
    @IdParam('projectId') projectId: number,
    @Body() input: CreateBackupRunDto,
    @Req() req: AuthRequest & ContextRequest,
  ): Promise<BackupRunDto> {
    return this.backups.createRun(req.actor!, projectId, input.revisionId, req.requestId!);
  }
  @Get('runs')
  list(
    @IdParam('projectId') projectId: number,
    @Query() input: PaginationQueryDto,
    @Req() req: AuthRequest,
  ): Promise<BackupRunListDto> {
    return this.backups.list(req.actor!, projectId, input.limit, input.cursor);
  }
  @Get('runs/:runId')
  @ApiParam({ name: 'runId', schema: entityIdSchema })
  run(
    @IdParam('projectId') projectId: number,
    @IdParam('runId') runId: number,
    @Req() req: AuthRequest,
  ): Promise<BackupRunDto> {
    return this.backups.run(req.actor!, projectId, runId);
  }
  /** Explicitly retry a failed/conflicted run after resolving access or remote-branch conflicts. This never force-pushes. */
  @Post('runs/:runId/retry')
  @HttpCode(202)
  @ApiParam({ name: 'runId', schema: entityIdSchema })
  retry(
    @IdParam('projectId') projectId: number,
    @IdParam('runId') runId: number,
    @Req() req: AuthRequest,
  ): Promise<BackupRunDto> {
    return this.backups.retry(req.actor!, projectId, runId);
  }
}
