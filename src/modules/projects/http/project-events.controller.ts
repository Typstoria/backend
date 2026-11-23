import { Controller, Get, Headers, Req, Res } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOkResponse,
  ApiParam,
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { IdParam } from '../../../common/ids/parse-id.pipe';
import { entityIdSchema } from '../../../common/http/entity-id-schema';
import { readBearerToken, type AuthRequest } from '../../identity/http/auth-request';
import { ProjectEvents } from '../application/project-events.service';
@Controller('projects/:projectId/events')
@ApiTags('Project events')
@ApiBearerAuth('bearer')
export class ProjectEventsController {
  constructor(private readonly events: ProjectEvents) {}
  /** Stream bounded project.changed hints. Refetch REST state on reset; reconnect with Last-Event-ID for recent replay. */
  @Get()
  @ApiProduces('text/event-stream')
  @ApiParam({ name: 'projectId', schema: entityIdSchema })
  @ApiHeader({ name: 'Last-Event-ID', required: false })
  @ApiOkResponse({ schema: { type: 'string' } })
  async open(
    @IdParam('projectId') projectId: number,
    @Req() req: AuthRequest,
    @Res() res: Response,
    @Headers('last-event-id') last: string | undefined,
  ): Promise<void> {
    await this.events.open(
      req.actor!,
      readBearerToken(req)!,
      projectId,
      last && last.length <= 128 ? last : undefined,
      res,
    );
  }
}
