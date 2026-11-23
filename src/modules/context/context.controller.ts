import { CandidateMaterialQueryDto, CandidateMaterialReadDto } from './context.dto';
import {
  Controller,
  Get,
  Post,
  Query,
  Req,
  Body,
  UploadedFile,
  UseInterceptors,
  StreamableFile,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiParam, ApiTags } from '@nestjs/swagger';
import { entityIdSchema } from '../../common/http/entity-id-schema';
import { IdParam } from '../../common/ids/parse-id.pipe';
import type { ContextRequest } from '../../common/http/request-context';
import type { AuthRequest } from '../identity/http/auth-request';
import { NoStoreInterceptor } from '../identity/http/no-store.interceptor';
import type { UploadedResource } from '../files/domain/resource-file';
import { FileRevisionQueryDto } from '../projects/http/projects.dto';
import { ContextService } from './context.service';
import {
  MaterialVersionDto,
  MaterialListDto,
  MaterialReadDto,
  ReadMaterialQueryDto,
  SearchMaterialsDto,
  MaterialSearchDto,
} from './context.dto';

@ApiTags('Context materials')
@ApiBearerAuth('bearer')
@ApiParam({ name: 'projectId', schema: entityIdSchema })
@UseInterceptors(NoStoreInterceptor)
@Controller('projects/:projectId')
export class ContextController {
  constructor(private readonly context: ContextService) {}
  /** Stage a context material and queue extraction. Attach its versionId via changes/proposal; upload does not change the document. */
  @Post('material-versions')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 0, parts: 1 },
    }),
  )
  upload(
    @IdParam('projectId') projectId: number,
    @UploadedFile() file: UploadedResource | undefined,
    @Req() req: AuthRequest & ContextRequest,
  ): Promise<MaterialVersionDto> {
    return this.context.upload(req.actor!, projectId, file, req.requestId!);
  }
  /** Poll extraction: pending/running/ready/failed. Failure never prevents downloading original bytes. */
  @Get('material-versions/:versionId')
  @ApiParam({ name: 'versionId', schema: entityIdSchema })
  status(
    @IdParam('projectId') projectId: number,
    @IdParam('versionId') id: number,
    @Req() req: AuthRequest,
  ): Promise<MaterialVersionDto> {
    return this.context.status(req.actor!, projectId, id);
  }
  /** List immutable material references at an accepted revision; excluded from the Typst compile root. */
  @Get('materials')
  list(
    @IdParam('projectId') projectId: number,
    @Query() q: FileRevisionQueryDto,
    @Req() req: AuthRequest,
  ): Promise<MaterialListDto> {
    return this.context.list(req.actor!, projectId, q.revisionId);
  }
  /** Read extracted chunks with page/sheet/row/line provenance. Pin revisionId while paging. */
  @Get('materials/:materialId')
  @ApiParam({ name: 'materialId', schema: entityIdSchema })
  read(
    @IdParam('projectId') projectId: number,
    @IdParam('materialId') id: number,
    @Query() q: ReadMaterialQueryDto,
    @Req() req: AuthRequest,
  ): Promise<MaterialReadDto> {
    return this.context.read(req.actor!, projectId, id, q.revisionId, q.offset, q.limit);
  }
  /** Download original material bytes at a selected accepted revision. */
  @Get('materials/:materialId/download')
  @ApiParam({ name: 'materialId', schema: entityIdSchema })
  async download(
    @IdParam('projectId') projectId: number,
    @IdParam('materialId') id: number,
    @Query() q: FileRevisionQueryDto,
    @Req() req: AuthRequest,
  ): Promise<StreamableFile> {
    const file = await this.context.download(req.actor!, projectId, id, q.revisionId);
    return new StreamableFile(file.content, {
      type: 'application/octet-stream',
      disposition: `attachment; filename="material-${id}"`,
      length: file.content.length,
    });
  }
  /** Literal case-sensitive search across extracted materials; use nextCursor.materialId/offset and revisionId to continue. */
  @Post('materials/search')
  search(
    @IdParam('projectId') projectId: number,
    @Body() q: SearchMaterialsDto,
    @Req() req: AuthRequest,
  ): Promise<MaterialSearchDto> {
    return this.context.search(req.actor!, projectId, q);
  }
  /** Inspect extracted material text in an immutable proposal candidate before accepting it. */
  @Get('proposals/:proposalId/materials/:materialId')
  @ApiParam({ name: 'proposalId', schema: entityIdSchema })
  @ApiParam({ name: 'materialId', schema: entityIdSchema })
  candidate(
    @IdParam('projectId') projectId: number,
    @IdParam('proposalId') proposalId: number,
    @IdParam('materialId') materialId: number,
    @Query() q: CandidateMaterialQueryDto,
    @Req() req: AuthRequest,
  ): Promise<CandidateMaterialReadDto> {
    return this.context.readCandidate(
      req.actor!,
      projectId,
      proposalId,
      materialId,
      q.version,
      q.offset,
      q.limit,
    );
  }
  /** Download original context bytes from an immutable proposal candidate for review. */
  @Get('proposals/:proposalId/materials/:materialId/download')
  @ApiParam({ name: 'proposalId', schema: entityIdSchema })
  @ApiParam({ name: 'materialId', schema: entityIdSchema })
  async candidateDownload(
    @IdParam('projectId') projectId: number,
    @IdParam('proposalId') proposalId: number,
    @IdParam('materialId') materialId: number,
    @Query() q: CandidateMaterialQueryDto,
    @Req() req: AuthRequest,
  ): Promise<StreamableFile> {
    const bytes = await this.context.downloadCandidate(
      req.actor!,
      projectId,
      proposalId,
      materialId,
      q.version,
    );
    return new StreamableFile(bytes, {
      type: 'application/octet-stream',
      disposition: `attachment; filename="material-${materialId}"`,
      length: bytes.length,
    });
  }
}
