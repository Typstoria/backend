import { PaginationQueryDto } from '../../common/http/pagination-query.dto';
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Post,
  Query,
  Req,
  StreamableFile,
  UseInterceptors,
  Param,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOkResponse,
  ApiParam,
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { entityIdSchema } from '../../common/http/entity-id-schema';
import { IdParam } from '../../common/ids/parse-id.pipe';
import type { ContextRequest } from '../../common/http/request-context';
import type { AuthRequest } from '../identity/http/auth-request';
import { Public } from '../identity/http/auth-policy';
import { NoStoreInterceptor } from '../identity/http/no-store.interceptor';
import { ProjectCreatedDto } from '../projects/http/projects.dto';
import { systemTemplates } from './system-templates';
import { TemplatesService } from './templates.service';
import {
  CopyTemplateDto,
  CreateTemplateDto,
  CreatedTemplateShareDto,
  CreateTemplateShareDto,
  SystemTemplateDto,
  TemplateDto,
  TemplateListDto,
  TemplatePathDto,
  TemplatePreviewDto,
  TemplateShareListDto,
} from './templates.dto';

const attachment = (bytes: Buffer, name = 'template.zip', type = 'application/zip') =>
  new StreamableFile(bytes, {
    type,
    length: bytes.length,
    disposition: `attachment; filename="${name}"`,
  });

@ApiTags('Templates')
@UseInterceptors(NoStoreInterceptor)
@Controller()
export class SystemTemplatesController {
  constructor(private readonly templates: TemplatesService) {}
  /** List immutable built-in templates. No account required. */
  @Get('templates/system')
  @Public()
  systems(): SystemTemplateDto[] {
    return this.templates.systems();
  }
  /** Preview a built-in template. */
  @Get('templates/system/:key')
  @Public()
  @ApiParam({ name: 'key', enum: systemTemplates.map(({ key }) => key) })
  system(@Param('key') key: string): TemplatePreviewDto {
    return this.templates.systemPreview(key);
  }
  /** Create an independent revision-1 project from a built-in template. */
  /** Document files for rendering the first page in the browser. */
  @Get('templates/system/:key/cover-source')
  @Public()
  @ApiParam({ name: 'key', enum: systemTemplates.map(({ key }) => key) })
  @ApiProduces('application/zip')
  @ApiOkResponse({ schema: { type: 'string', format: 'binary' } })
  async coverSource(@Param('key') key: string): Promise<StreamableFile> {
    return attachment(await this.templates.systemCoverSource(key));
  }
  @ApiBearerAuth('bearer')
  @Post('templates/system/:key/copy')
  @ApiParam({ name: 'key', enum: systemTemplates.map(({ key }) => key) })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  copySystem(
    @Param('key') slug: string,
    @Body() input: CopyTemplateDto,
    @Headers('idempotency-key') key: string | undefined,
    @Req() req: AuthRequest & ContextRequest,
  ): Promise<ProjectCreatedDto> {
    return this.templates.copySystem(req.actor!, slug, input, key, req.requestId!);
  }
}

@ApiTags('Templates')
@ApiBearerAuth('bearer')
@UseInterceptors(NoStoreInterceptor)
@Controller()
export class TemplatesController {
  constructor(private readonly templates: TemplatesService) {}
  /** Freeze the selected accepted revision into an independent template version. Context/materials are excluded unless includeContext=true. */
  @Post('projects/:projectId/template-versions')
  @ApiParam({ name: 'projectId', schema: entityIdSchema })
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  create(
    @IdParam('projectId') projectId: number,
    @Body() input: CreateTemplateDto,
    @Req() req: AuthRequest & ContextRequest,
  ): Promise<TemplateDto> {
    return this.templates.create(req.actor!, projectId, input, req.requestId!);
  }
  /** List the owner's immutable template versions. */
  @Get('templates')
  list(@Query() q: PaginationQueryDto, @Req() req: AuthRequest): Promise<TemplateListDto> {
    return this.templates.list(req.actor!, q.limit, q.cursor);
  }
  /** Inspect an owned template version. IDs belong to templates, not source projects. */
  @Get('templates/:templateId')
  @ApiParam({ name: 'templateId', schema: entityIdSchema })
  get(@IdParam('templateId') id: number, @Req() req: AuthRequest): Promise<TemplatePreviewDto> {
    return this.templates.get(req.actor!, id);
  }
  /** Document-only source for rendering an owned template cover. */
  @Get('templates/:templateId/cover-source')
  @ApiParam({ name: 'templateId', schema: entityIdSchema })
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @ApiProduces('application/zip')
  @ApiOkResponse({ schema: { type: 'string', format: 'binary' } })
  async coverSource(
    @IdParam('templateId') id: number,
    @Req() req: AuthRequest,
  ): Promise<StreamableFile> {
    return attachment(await this.templates.ownedCoverSource(req.actor!, id));
  }
  /** Download an owned template as a portable archive. */
  @Get('templates/:templateId/download')
  @ApiParam({ name: 'templateId', schema: entityIdSchema })
  @ApiProduces('application/zip')
  @ApiOkResponse({ schema: { type: 'string', format: 'binary' } })
  async download(
    @IdParam('templateId') id: number,
    @Req() req: AuthRequest,
  ): Promise<StreamableFile> {
    return attachment(await this.templates.download(req.actor!, id));
  }
  /** Read one file's original bytes for template preview; never renders HTML/SVG inline. */
  @Get('templates/:templateId/file')
  @ApiParam({ name: 'templateId', schema: entityIdSchema })
  @ApiProduces('application/octet-stream')
  @ApiOkResponse({ schema: { type: 'string', format: 'binary' } })
  async file(
    @IdParam('templateId') id: number,
    @Query() q: TemplatePathDto,
    @Req() req: AuthRequest,
  ): Promise<StreamableFile> {
    return attachment(
      await this.templates.file(req.actor!, id, q.path),
      'template-file',
      'application/octet-stream',
    );
  }
  /** Copy this immutable version into a new private project with new IDs, blobs scoped to the recipient and revision 1. */
  @Post('templates/:templateId/copy')
  @ApiParam({ name: 'templateId', schema: entityIdSchema })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  copy(
    @IdParam('templateId') id: number,
    @Body() input: CopyTemplateDto,
    @Headers('idempotency-key') key: string | undefined,
    @Req() req: AuthRequest & ContextRequest,
  ): Promise<ProjectCreatedDto> {
    return this.templates.copy(req.actor!, id, input, key, req.requestId!);
  }
  /** Delete the template version and revoke all its shares. Existing independent copies remain available. */
  @Delete('templates/:templateId')
  @HttpCode(204)
  @ApiParam({ name: 'templateId', schema: entityIdSchema })
  remove(
    @IdParam('templateId') id: number,
    @Req() req: AuthRequest & ContextRequest,
  ): Promise<void> {
    return this.templates.remove(req.actor!, id, req.requestId!);
  }
  /** Create an expiring read/copy capability. The returned secret is shown once and stored only as a hash. */
  @Post('templates/:templateId/shares')
  @ApiParam({ name: 'templateId', schema: entityIdSchema })
  share(
    @IdParam('templateId') id: number,
    @Body() input: CreateTemplateShareDto,
    @Req() req: AuthRequest & ContextRequest,
  ): Promise<CreatedTemplateShareDto> {
    return this.templates.createShare(req.actor!, id, input.expiresInDays, req.requestId!);
  }
  /** List share metadata without secrets. */
  @Get('templates/:templateId/shares')
  @ApiParam({ name: 'templateId', schema: entityIdSchema })
  shares(
    @IdParam('templateId') id: number,
    @Query() q: PaginationQueryDto,
    @Req() req: AuthRequest,
  ): Promise<TemplateShareListDto> {
    return this.templates.shares(req.actor!, id, q.limit, q.cursor);
  }
  /** Revoke a share immediately; repeated revocation succeeds. */
  @Delete('templates/:templateId/shares/:shareId')
  @HttpCode(204)
  @ApiParam({ name: 'templateId', schema: entityIdSchema })
  @ApiParam({ name: 'shareId', schema: entityIdSchema })
  revoke(
    @IdParam('templateId') id: number,
    @IdParam('shareId') shareId: number,
    @Req() req: AuthRequest & ContextRequest,
  ): Promise<void> {
    return this.templates.revoke(req.actor!, id, shareId, req.requestId!);
  }
}

@ApiTags('Shared templates')
@UseInterceptors(NoStoreInterceptor)
@Controller('template-shares')
@ApiHeader({
  name: 'X-Template-Share',
  required: true,
  description: 'Secret from the share URL fragment; never send it as a query parameter.',
})
@Throttle({ default: { limit: 30, ttl: 60000 } })
export class SharedTemplatesController {
  constructor(private readonly templates: TemplatesService) {}
  /** Preview only the fixed shared template. Does not expose its owner's project or account IDs. */
  @Get('preview')
  @Public()
  preview(@Headers('x-template-share') token: string | undefined): Promise<TemplatePreviewDto> {
    return this.templates.sharedPreview(token);
  }
  /** Document-only source for rendering a shared template cover. */
  @Get('cover-source')
  @Public()
  @ApiProduces('application/zip')
  @ApiOkResponse({ schema: { type: 'string', format: 'binary' } })
  async coverSource(
    @Headers('x-template-share') token: string | undefined,
  ): Promise<StreamableFile> {
    return attachment(await this.templates.sharedCoverSource(token));
  }
  /** Download only the fixed shared template. Revoked/expired/invalid secrets all return 404. */
  @Get('download')
  @Public()
  @ApiProduces('application/zip')
  @ApiOkResponse({ schema: { type: 'string', format: 'binary' } })
  async download(@Headers('x-template-share') token: string | undefined): Promise<StreamableFile> {
    return attachment(await this.templates.sharedDownload(token));
  }
  /** Read one file from the shared fixed snapshot. */
  @Get('file')
  @Public()
  @ApiProduces('application/octet-stream')
  @ApiOkResponse({ schema: { type: 'string', format: 'binary' } })
  async file(
    @Headers('x-template-share') token: string | undefined,
    @Query() q: TemplatePathDto,
  ): Promise<StreamableFile> {
    return attachment(
      await this.templates.sharedFile(token, q.path),
      'template-file',
      'application/octet-stream',
    );
  }
  /** Authenticated web-only copy. Revocation is rechecked under a lock before committing the new project. */
  @Post('copy')
  @ApiBearerAuth('bearer')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  copy(
    @Headers('x-template-share') token: string | undefined,
    @Body() input: CopyTemplateDto,
    @Headers('idempotency-key') key: string | undefined,
    @Req() req: AuthRequest & ContextRequest,
  ): Promise<ProjectCreatedDto> {
    return this.templates.sharedCopy(req.actor!, token, input, key, req.requestId!);
  }
}
