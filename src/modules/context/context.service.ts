import { createHash } from 'node:crypto';
import { checkOwnerQuota, publishBlobs } from '../files/infrastructure/owner-quota';
import { validateMaterialFile } from './material-file';
import { Proposal } from '../proposals/infrastructure/persistence/entities/proposal.entity';
import { ProposalCandidate } from '../proposals/infrastructure/persistence/entities/proposal-candidate.entity';
import type { CandidateMaterialReadDto } from './context.dto';
import { HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import { requireScope } from '../../common/actor/access-policy';
import type { UserActor } from '../../common/actor/actor';
import { BlobStorage } from '../files/infrastructure/blob-storage';
import { Blob } from '../files/infrastructure/persistence/entities/blob.entity';
import type { UploadedResource } from '../files/domain/resource-file';
import { ProjectsService } from '../projects/application/projects.service';
import { ProjectRevision } from '../revisions/infrastructure/persistence/entities/project-revision.entity';
import { AuditEvent } from '../audit/infrastructure/persistence/entities/audit-event.entity';
import { MaterialVersion } from './material-version.entity';
import { readMaterials, type DraftMaterial } from './material-draft';
import type {
  MaterialVersionDto,
  MaterialListDto,
  MaterialReadDto,
  MaterialSearchDto,
  SearchMaterialsDto,
} from './context.dto';

@Injectable()
export class ContextService {
  constructor(
    private readonly db: DataSource,
    private readonly projects: ProjectsService,
    private readonly storage: BlobStorage,
  ) {}
  async upload(
    actor: UserActor,
    projectId: number,
    file: UploadedResource | undefined,
    requestId: string,
  ): Promise<MaterialVersionDto> {
    requireScope(actor, 'context:read', 'uploads:stage');
    await this.projects.ownedProject(this.db.manager, actor, projectId);
    const { filename, mediaType } = validateMaterialFile(file);
    if (!file) throw new Error('Validated file missing');
    await this.quota(this.db.manager, actor.userId, file.buffer.length);
    await checkOwnerQuota(this.db.manager, actor.userId, [
      {
        sha256: createHash('sha256').update(file.buffer).digest('hex'),
        sizeBytes: file.buffer.length,
      },
    ]);
    const stored = await this.storage.put(actor.userId, file.buffer);
    return this.db.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `materials:${actor.userId}`,
      ]);
      await this.projects.ownedProject(manager, actor, projectId, true);
      await this.quota(manager, actor.userId, file.buffer.length);
      await publishBlobs(manager, actor.userId, [{ ...stored, mediaType }]);
      const blob = await manager.findOneByOrFail(Blob, {
        ownerId: actor.userId,
        sha256: stored.sha256,
      });
      const version = await manager.save(
        MaterialVersion,
        manager.create(MaterialVersion, {
          ownerId: actor.userId,
          projectId,
          blobId: blob.id,
          filename,
          mediaType,
          sha256: stored.sha256,
          sizeBytes: stored.sizeBytes,
          status: 'pending',
          errorCode: null,
          parserFingerprint: null,
        }),
      );
      await manager.insert(AuditEvent, {
        projectId,
        actorId: actor.userId,
        credentialId: actor.credentialId,
        channel: actor.channel,
        action: 'material.staged',
        requestId,
      });
      return this.dto(version);
    });
  }
  async status(
    actor: UserActor,
    projectId: number,
    versionId: number,
  ): Promise<MaterialVersionDto> {
    requireScope(actor, 'context:read');
    await this.projects.ownedProject(this.db.manager, actor, projectId);
    const row = await this.db.manager.findOneBy(MaterialVersion, {
      id: versionId,
      projectId,
      ownerId: actor.userId,
    });
    if (!row) throw new NotFoundException('Material version not found');
    return this.dto(row);
  }
  async list(actor: UserActor, projectId: number, revisionId?: number): Promise<MaterialListDto> {
    const revision = await this.revision(actor, projectId, revisionId);
    return {
      revisionId: revision.id,
      items: await readMaterials(this.db.manager, projectId, revision.snapshotId),
    };
  }
  async read(
    actor: UserActor,
    projectId: number,
    materialId: number,
    revisionId?: number,
    offset = 0,
    limit = 5,
  ): Promise<MaterialReadDto> {
    const selected = await this.select(actor, projectId, materialId, revisionId);
    return {
      revisionId: selected.revision.id,
      ...(await this.extracted(projectId, selected.material, offset, limit)),
    };
  }
  async download(actor: UserActor, projectId: number, materialId: number, revisionId?: number) {
    const selected = await this.select(actor, projectId, materialId, revisionId);
    return this.original(actor, projectId, selected.material);
  }

  async search(
    actor: UserActor,
    projectId: number,
    input: SearchMaterialsDto,
  ): Promise<MaterialSearchDto> {
    const { revisionId, items } = await this.list(actor, projectId, input.revisionId);
    const matches: MaterialSearchDto['matches'] = [];
    let nextCursor: MaterialSearchDto['nextCursor'] = null;
    let budget = 4 * 1024 * 1024;
    for (const material of items) {
      if (input.materialId !== undefined && material.materialId < input.materialId) continue;
      // Load one bounded extraction at a time; continuation also advances on a no-match budget stop.
      if (budget <= 0) {
        nextCursor = { materialId: material.materialId, offset: 0 };
        break;
      }
      const version = await this.db
        .getRepository(MaterialVersion)
        .createQueryBuilder('version')
        .addSelect('version.chunks')
        .where('version.id=:id AND version.projectId=:projectId', {
          id: material.versionId,
          projectId,
        })
        .getOneOrFail();
      const offset = input.materialId === material.materialId ? input.offset : 0;
      for (const chunk of version.chunks.slice(offset)) {
        const column = chunk.text.indexOf(input.query);
        budget -= Buffer.byteLength(chunk.text);
        if ((column >= 0 && matches.length >= Math.min(input.limit, 50)) || budget < 0) {
          nextCursor = { materialId: material.materialId, offset: chunk.index };
          break;
        }
        if (column >= 0)
          matches.push({
            ...chunk,
            text: chunk.text.slice(Math.max(0, column - 80), column + 240),
            materialId: material.materialId,
            versionId: material.versionId,
            sha256: material.sha256,
            name: material.name,
          });
      }
      if (nextCursor) break;
    }
    return { revisionId, matches, nextCursor };
  }
  async readCandidate(
    actor: UserActor,
    projectId: number,
    proposalId: number,
    materialId: number,
    version?: number,
    offset = 0,
    limit = 5,
  ): Promise<CandidateMaterialReadDto> {
    const selected = await this.selectCandidate(actor, projectId, proposalId, materialId, version);
    return {
      proposalId,
      candidateVersion: selected.candidate.version,
      baseRevisionId: selected.candidate.baseRevisionId,
      ...(await this.extracted(projectId, selected.material, offset, limit)),
    };
  }
  async downloadCandidate(
    actor: UserActor,
    projectId: number,
    proposalId: number,
    materialId: number,
    version?: number,
  ) {
    const selected = await this.selectCandidate(actor, projectId, proposalId, materialId, version);
    return (await this.original(actor, projectId, selected.material)).content;
  }
  private async extracted(
    projectId: number,
    material: DraftMaterial,
    offset: number,
    limit: number,
  ) {
    const row = await this.db
      .getRepository(MaterialVersion)
      .createQueryBuilder('version')
      .addSelect('version.chunks')
      .where('version.id=:id AND version.projectId=:projectId', {
        id: material.versionId,
        projectId,
      })
      .getOneOrFail();
    const end = offset + limit;
    return {
      ...this.dto(row),
      materialId: material.materialId,
      name: material.name,
      chunks: row.chunks.slice(offset, end),
      nextOffset: end < row.chunks.length ? end : null,
    };
  }
  private async original(actor: UserActor, projectId: number, material: DraftMaterial) {
    const version = await this.db.manager.findOneByOrFail(MaterialVersion, {
      id: material.versionId,
      projectId,
    });
    const blob = await this.db
      .getRepository(Blob)
      .createQueryBuilder('blob')
      .addSelect('blob.storageKey')
      .where('blob.id=:id AND blob.ownerId=:owner', { id: version.blobId, owner: actor.userId })
      .getOneOrFail();
    return { content: await this.storage.read(actor.userId, blob), mediaType: version.mediaType };
  }
  private async selectCandidate(
    actor: UserActor,
    projectId: number,
    proposalId: number,
    materialId: number,
    version?: number,
  ) {
    requireScope(actor, 'changes:read', 'context:read');
    await this.projects.ownedProject(this.db.manager, actor, projectId);
    const proposal = await this.db.manager.findOneBy(Proposal, { id: proposalId, projectId });
    if (!proposal) throw new NotFoundException('Proposal not found');
    const candidate = await this.db.manager.findOneBy(ProposalCandidate, {
      proposalId,
      projectId,
      version: version ?? proposal.version,
    });
    if (!candidate) throw new NotFoundException('Candidate version not found');
    const material = (await readMaterials(this.db.manager, projectId, candidate.snapshotId)).find(
      (m) => m.materialId === materialId,
    );
    if (!material) throw new NotFoundException('Material not in this candidate');
    return { candidate, material };
  }
  private async select(
    actor: UserActor,
    projectId: number,
    materialId: number,
    revisionId?: number,
  ) {
    const revision = await this.revision(actor, projectId, revisionId);
    const material = (await readMaterials(this.db.manager, projectId, revision.snapshotId)).find(
      (m) => m.materialId === materialId,
    );
    if (!material) throw new NotFoundException('Material not in this revision');
    return { revision, material };
  }
  private async revision(actor: UserActor, projectId: number, revisionId?: number) {
    requireScope(actor, 'context:read');
    const project = await this.projects.ownedProject(this.db.manager, actor, projectId);
    const row = await this.db.manager.findOneBy(ProjectRevision, {
      id: revisionId ?? project.currentRevisionId,
      projectId,
    });
    if (!row) throw new NotFoundException('Revision not found');
    return row;
  }
  private dto(row: MaterialVersion): MaterialVersionDto {
    return {
      versionId: row.id,
      filename: row.filename,
      sha256: row.sha256,
      sizeBytes: row.sizeBytes,
      mediaType: row.mediaType,
      status: row.status,
      errorCode: row.errorCode,
      parserFingerprint: row.parserFingerprint,
      createdAt: row.createdAt.toISOString(),
    };
  }
  private async quota(manager: EntityManager, ownerId: number, size: number) {
    const usage = await manager
      .createQueryBuilder(MaterialVersion, 'version')
      .select('count(*)::int', 'count')
      .addSelect('COALESCE(sum(version.sizeBytes),0)', 'bytes')
      .where('version.ownerId=:ownerId', { ownerId })
      .getRawOne<{ count: number; bytes: string }>();
    if (usage!.count >= 400 || Number(usage!.bytes) + size > 256 * 1024 * 1024)
      throw new HttpException(
        {
          code: 'MATERIAL_QUOTA_EXCEEDED',
          message:
            'At most 400 material versions / 256 MiB per owner, including staged and historical versions',
        },
        429,
      );
  }
}
