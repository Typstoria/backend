import {
  Body,
  Controller,
  Get,
  Headers,
  Post,
  Query,
  Req,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiHeader,
  ApiOkResponse,
  ApiParam,
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { ContextRequest } from '../../common/http/request-context';
import { IdParam } from '../../common/ids/parse-id.pipe';
import { entityIdSchema } from '../../common/http/entity-id-schema';
import type { AuthRequest } from '../identity/http/auth-request';
import { NoStoreInterceptor } from '../identity/http/no-store.interceptor';
import { ProjectCreatedDto } from '../projects/http/projects.dto';
import type { UploadedResource } from '../files/domain/resource-file';
import { MAX_ARCHIVE_BYTES } from './zip';
import { TransferService } from './transfer.service';
import { ExportProjectDto, ImportProjectDto } from './transfer.dto';

@ApiTags('Transfer')
@ApiBearerAuth('bearer')
@UseInterceptors(NoStoreInterceptor)
@Controller('projects')
export class TransferController {
  constructor(private readonly transfer: TransferService) {}
  /** Validate the entire ZIP in staging, then atomically create revision 1. Restores portable annotations when included. */
  @Post('import')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiConsumes('multipart/form-data')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file', 'title'],
      properties: {
        file: { type: 'string', format: 'binary' },
        title: { type: 'string', maxLength: 200 },
        entrypoint: {
          type: 'string',
          description: 'Required for a manifest-free archive with multiple .typ files',
        },
      },
    },
  })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_ARCHIVE_BYTES, files: 1, fields: 2, fieldSize: 4096, parts: 3 },
    }),
  )
  import(
    @Body() input: ImportProjectDto,
    @UploadedFile() file: UploadedResource | undefined,
    @Headers('idempotency-key') key: string | undefined,
    @Req() req: AuthRequest & ContextRequest,
  ): Promise<ProjectCreatedDto> {
    if (!file?.buffer.length) throw new BadRequestException('Attach a ZIP in multipart field file');
    return this.transfer.import(
      req.actor!,
      input.title,
      file.buffer,
      input.entrypoint,
      key,
      req.requestId!,
    );
  }
  /** Export immutable source/resources; profile=project includes context/materials and supports opting in to annotations. Compilation outputs and private history are excluded. */
  @Get(':projectId/export')
  @ApiParam({ name: 'projectId', schema: entityIdSchema })
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiProduces('application/zip')
  @ApiOkResponse({ schema: { type: 'string', format: 'binary' } })
  async export(
    @IdParam('projectId') projectId: number,
    @Query() input: ExportProjectDto,
    @Req() req: AuthRequest,
  ): Promise<StreamableFile> {
    const bytes = await this.transfer.export(
      req.actor!,
      projectId,
      input.revisionId,
      input.profile,
      input.includeAnnotations,
    );
    return new StreamableFile(bytes, {
      type: 'application/zip',
      length: bytes.length,
      disposition: `attachment; filename="project-${projectId}-${input.profile}.zip"`,
    });
  }
}
