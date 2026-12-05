import { PaginationQueryDto } from '../../common/http/pagination-query.dto';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Patch,
  Post,
  Query,
  Req,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiNotFoundResponse,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { entityIdSchema } from '../../common/http/entity-id-schema';
import type { ContextRequest } from '../../common/http/request-context';
import { IdParam } from '../../common/ids/parse-id.pipe';
import type { AuthRequest } from '../identity/http/auth-request';
import { NoStoreInterceptor } from '../identity/http/no-store.interceptor';
import { FileRevisionQueryDto } from '../projects/http/projects.dto';
import { IntersectionType } from '@nestjs/swagger';
import { IsInt, Max, Min } from 'class-validator';
import { AnnotationListDto, CreateAnnotationDto, UpdateAnnotationDto } from './annotation.dto';
import { AnnotationsService } from './annotations.service';

class ListAnnotationsDto extends IntersectionType(PaginationQueryDto, FileRevisionQueryDto) {}
class AnnotationVersionDto {
  @IsInt() @Min(1) @Max(2147483647) expectedAnnotationVersion!: number;
}
class AnnotationMutationDto {
  id!: number;
  version!: number;
}

@ApiTags('Annotations')
@ApiBearerAuth('bearer')
@ApiParam({ name: 'projectId', schema: entityIdSchema })
@ApiConflictResponse({ description: 'ANNOTATION_VERSION_CONFLICT: reload before editing.' })
@ApiNotFoundResponse({
  description: 'Project, revision, annotation or selected file is not accessible.',
})
@UseInterceptors(NoStoreInterceptor)
@Controller('projects/:projectId/annotations')
export class AnnotationsController {
  constructor(private readonly annotations: AnnotationsService) {}
  /** List annotations with derived positions in the current or selected revision. No content is changed. */
  @Get()
  list(
    @IdParam('projectId') projectId: number,
    @Query() query: ListAnnotationsDto,
    @Req() req: AuthRequest,
  ): Promise<AnnotationListDto> {
    return this.annotations.list(
      req.actor!,
      projectId,
      query.limit,
      query.cursor,
      query.revisionId,
    );
  }
  /** Create a web annotation on an exact UTF-16 text selection; does not create a document revision. */
  @Post()
  create(
    @IdParam('projectId') projectId: number,
    @Body() input: CreateAnnotationDto,
    @Req() req: AuthRequest & ContextRequest,
  ): Promise<AnnotationMutationDto> {
    return this.annotations.create(req.actor!, projectId, input, req.requestId!);
  }
  /** Edit body/status or explicitly reanchor. Reanchor requires revisionId and anchor together. */
  @Patch(':annotationId')
  @ApiParam({ name: 'annotationId', schema: entityIdSchema })
  update(
    @IdParam('projectId') projectId: number,
    @IdParam('annotationId') id: number,
    @Body() input: UpdateAnnotationDto,
    @Req() req: AuthRequest & ContextRequest,
  ): Promise<AnnotationMutationDto> {
    return this.annotations.update(req.actor!, projectId, id, input, req.requestId!);
  }
  /** Permanently delete an annotation after checking its version. Historical file revisions remain unchanged. */
  @Delete(':annotationId')
  @HttpCode(204)
  @ApiParam({ name: 'annotationId', schema: entityIdSchema })
  remove(
    @IdParam('projectId') projectId: number,
    @IdParam('annotationId') id: number,
    @Body() input: AnnotationVersionDto,
    @Req() req: AuthRequest & ContextRequest,
  ): Promise<void> {
    return this.annotations.remove(
      req.actor!,
      projectId,
      id,
      input.expectedAnnotationVersion,
      req.requestId!,
    );
  }
}
