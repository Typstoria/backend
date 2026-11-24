import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  StreamableFile,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiParam,
  ApiProduces,
  ApiTags,
  ApiProperty,
  OmitType,
} from '@nestjs/swagger';
import { entityIdSchema } from '../../common/http/entity-id-schema';
import { IdParam } from '../../common/ids/parse-id.pipe';
import type { ContextRequest } from '../../common/http/request-context';
import type { AuthRequest } from '../identity/http/auth-request';
import { NoStoreInterceptor } from '../identity/http/no-store.interceptor';
import { FileRevisionQueryDto } from '../projects/http/projects.dto';
import { CompilationDto } from '../compilation/http/compilation.dto';
import { EditorService } from './editor.service';
import {
  CreateEditorSessionDto,
  EditorQueryDto,
  EditorResultDto,
  EditorSessionDto,
  EditorTicketDto,
  EditorUpdatedDto,
  UpdateEditorFileDto,
} from './editor.dto';
class EditorAvailabilityDto {
  available!: boolean;
}
class EditorMetadataDto extends OmitType(EditorSessionDto, [
  'ticket',
  'ticketExpiresAt',
  'webSocketPath',
] as const) {}
class DraftPreviewDto extends CompilationDto {
  isCurrentDraft!: boolean;
}
class SourceOutlineFileDto {
  fileId!: number;
  path!: string;
  documentVersion!: number;
  @ApiProperty({ type: 'array', items: { type: 'object', additionalProperties: true } })
  symbols!: unknown;
}
class SourceOutlineDto {
  projectId!: number;
  revisionId!: number;
  source!: string;
  files!: SourceOutlineFileDto[];
}

@ApiTags('Editor')
@ApiBearerAuth('bearer')
@UseInterceptors(NoStoreInterceptor)
@Controller()
export class EditorController {
  constructor(private readonly editor: EditorService) {}
  /** Whether the source editor tools are configured on this API instance. */
  @Get('editor/availability')
  availability(@Req() req: AuthRequest): Promise<EditorAvailabilityDto> {
    return this.editor.availability(req.actor!);
  }
  /** Start an isolated, ephemeral workspace at an accepted revision. Draft text is never saved automatically. */
  @Post('projects/:projectId/editor-sessions')
  @ApiParam({ name: 'projectId', schema: entityIdSchema })
  create(
    @IdParam('projectId') projectId: number,
    @Body() input: CreateEditorSessionDto,
    @Req() req: AuthRequest,
  ): Promise<EditorSessionDto> {
    return this.editor.create(req.actor!, projectId, input.revisionId);
  }
  /** Syntax outline at an immutable accepted revision, including partial symbols for invalid source. */
  @Get('projects/:projectId/outline')
  @ApiParam({ name: 'projectId', schema: entityIdSchema })
  outline(
    @IdParam('projectId') projectId: number,
    @Query() input: FileRevisionQueryDto,
    @Req() req: AuthRequest,
  ): Promise<SourceOutlineDto> {
    return this.editor.outline(req.actor!, projectId, input.revisionId);
  }
  /** Inspect current workspace metadata and document versions. */
  @Get('editor-sessions/:sessionId')
  @ApiParam({ name: 'sessionId', type: String, format: 'uuid' })
  get(@Param('sessionId') id: string, @Req() req: AuthRequest): Promise<EditorMetadataDto> {
    return this.editor.get(req.actor!, id);
  }
  /** Mint a one-use 30-second WebSocket ticket; send protocols typstoria.editor.v1 and ticket.<secret>. */
  @Post('editor-sessions/:sessionId/ticket')
  @ApiParam({ name: 'sessionId', type: String, format: 'uuid' })
  ticket(@Param('sessionId') id: string, @Req() req: AuthRequest): Promise<EditorTicketDto> {
    return this.editor.ticket(req.actor!, id);
  }
  /** Replace one unsaved text buffer using optimistic documentVersion. File paths/tree changes use ordinary project changes. */
  @Patch('editor-sessions/:sessionId/files/:fileId')
  @ApiParam({ name: 'sessionId', type: String, format: 'uuid' })
  @ApiParam({ name: 'fileId', schema: entityIdSchema })
  update(
    @Param('sessionId') id: string,
    @IdParam('fileId') fileId: number,
    @Body() input: UpdateEditorFileDto,
    @Req() req: AuthRequest,
  ): Promise<EditorUpdatedDto> {
    return this.editor.update(req.actor!, id, fileId, input.expectedDocumentVersion, input.content);
  }
  /** Run completion/hover/definition/formatting/outline/diagnostics on exactly this document version. Formatting returns edits. */
  @Post('editor-sessions/:sessionId/query')
  @HttpCode(200)
  @ApiParam({ name: 'sessionId', type: String, format: 'uuid' })
  query(
    @Param('sessionId') id: string,
    @Body() input: EditorQueryDto,
    @Req() req: AuthRequest,
  ): Promise<EditorResultDto> {
    return this.editor.query(req.actor!, id, input);
  }
  /** Queue an exact unsaved-draft preview through the ordinary sandboxed compiler and global admission limits. */
  @Post('editor-sessions/:sessionId/previews')
  @HttpCode(202)
  @ApiParam({ name: 'sessionId', type: String, format: 'uuid' })
  preview(
    @Param('sessionId') id: string,
    @Req() req: AuthRequest & ContextRequest,
  ): Promise<DraftPreviewDto> {
    return this.editor.preview(req.actor!, id, req.requestId!);
  }
  /** Poll preview and compare captured document versions with the current workspace. */
  @Get('editor-sessions/:sessionId/previews/:jobId')
  @ApiParam({ name: 'sessionId', type: String, format: 'uuid' })
  @ApiParam({ name: 'jobId', schema: entityIdSchema })
  previewResult(
    @Param('sessionId') id: string,
    @IdParam('jobId') jobId: number,
    @Req() req: AuthRequest,
  ): Promise<DraftPreviewDto> {
    return this.editor.previewResult(req.actor!, id, jobId);
  }
  /** Download a private draft PDF; it is never the accepted revision's authoritative PDF. */
  @Get('editor-sessions/:sessionId/previews/:jobId/pdf')
  @ApiParam({ name: 'sessionId', type: String, format: 'uuid' })
  @ApiParam({ name: 'jobId', schema: entityIdSchema })
  @ApiProduces('application/pdf')
  @ApiOkResponse({ schema: { type: 'string', format: 'binary' } })
  async pdf(
    @Param('sessionId') id: string,
    @IdParam('jobId') jobId: number,
    @Req() req: AuthRequest,
  ): Promise<StreamableFile> {
    const bytes = await this.editor.previewPdf(req.actor!, id, jobId);
    return new StreamableFile(bytes, {
      type: 'application/pdf',
      length: bytes.length,
      disposition: 'attachment; filename="draft-preview.pdf"',
    });
  }
  /** Stop the native process, delete the workspace and expire its private previews. */
  @Delete('editor-sessions/:sessionId')
  @HttpCode(204)
  @ApiParam({ name: 'sessionId', type: String, format: 'uuid' })
  remove(@Param('sessionId') id: string, @Req() req: AuthRequest): Promise<void> {
    return this.editor.remove(req.actor!, id);
  }
}
