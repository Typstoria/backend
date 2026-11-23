import { Controller, Get, Req, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { DataSource } from 'typeorm';
import { requireWeb } from '../../../common/actor/access-policy';
import type { AuthRequest } from '../../identity/http/auth-request';
import { VerifiedRequired } from '../../identity/http/auth-policy';
import { NoStoreInterceptor } from '../../identity/http/no-store.interceptor';
import { OWNER_LIMITS, ownerUsage } from '../infrastructure/owner-quota';
import { OwnerUsageDto } from './storage.dto';

@Controller('storage')
@ApiTags('Storage')
@ApiBearerAuth('bearer')
@VerifiedRequired()
@UseInterceptors(NoStoreInterceptor)
export class StorageController {
  constructor(private readonly db: DataSource) {}
  /** Owner-wide persisted storage/history usage; duplicate file bytes count once. */
  @Get('usage')
  async usage(@Req() req: AuthRequest): Promise<OwnerUsageDto> {
    requireWeb(req.actor!);
    const usage = await ownerUsage(this.db.manager, req.actor!.userId);
    return {
      usedBytes: usage.bytes,
      maxBytes: OWNER_LIMITS.bytes,
      blobs: usage.blobs,
      maxBlobs: OWNER_LIMITS.blobs,
      snapshots: usage.snapshots,
      maxSnapshots: OWNER_LIMITS.snapshots,
      revisions: usage.revisions,
      maxRevisions: OWNER_LIMITS.revisions,
      compilations: usage.compilations,
      maxCompilations: OWNER_LIMITS.compilations,
    };
  }
}
