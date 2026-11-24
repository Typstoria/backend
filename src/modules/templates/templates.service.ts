import { createHash } from 'node:crypto';
import { checkOwnerQuota, publishBlobs } from '../files/infrastructure/owner-quota';
import { randomBytes } from 'node:crypto';
import { Injectable, NotFoundException, HttpException } from '@nestjs/common';
import { DataSource, IsNull, LessThan, MoreThan, type EntityManager } from 'typeorm';
import type { UserActor } from '../../common/actor/actor';
import { requireWeb } from '../../common/actor/access-policy';
import { AppConfigService } from '../../config/app-config.service';
import { BlobStorage } from '../files/infrastructure/blob-storage';
import { Blob } from '../files/infrastructure/persistence/entities/blob.entity';
import { User } from '../identity/infrastructure/persistence/entities/user.entity';
import { ProjectsService } from '../projects/application/projects.service';
import { TransferService } from '../transfer/transfer.service';
import { contentHash, exportBundle, importBundle, type TransferBundle } from '../transfer/bundle';
import { requireIdempotencyKey } from '../projects/domain/idempotency';
import { AuditEvent } from '../audit/infrastructure/persistence/entities/audit-event.entity';
import { TemplateVersion } from './template-version.entity';
import { TemplateShare } from './template-share.entity';
import { systemTemplates } from './system-templates';
import type {
  CreateTemplateDto,
  CopyTemplateDto,
  TemplateDto,
  TemplateListDto,
  TemplatePreviewDto,
  CreatedTemplateShareDto,
  TemplateShareDto,
  TemplateShareListDto,
} from './templates.dto';

@Injectable()
export class TemplatesService {
  constructor(
    private readonly db: DataSource,
    private readonly projects: ProjectsService,
    private readonly transfer: TransferService,
    private readonly storage: BlobStorage,
    private readonly config: AppConfigService,
  ) {}
  systems() {
    return systemTemplates.map(({ key, title, description }) => ({ key, title, description }));
  }
  system(key: string) {
    const template = systemTemplates.find((t) => t.key === key);
    if (!template) throw new NotFoundException('System template not found');
    return template;
  }
  systemPreview(key: string): TemplatePreviewDto {
    const t = this.system(key);
    return this.preview(t.title, t.description, false, t.bundle);
  }
  systemCoverSource(key: string) {
    return this.coverSource(this.system(key).bundle);
  }
  async ownedCoverSource(actor: UserActor, id: number) {
    requireWeb(actor);
    return this.coverSource(await this.bundle(await this.owned(this.db.manager, actor, id)));
  }
  async sharedCoverSource(token: string | undefined) {
    const { template } = await this.shared(this.db.manager, token);
    return this.coverSource(await this.bundle(template));
  }
  private coverSource(bundle: TransferBundle) {
    return exportBundle({ ...bundle, contextText: '', materials: [] }, 'document');
  }
  copySystem(
    actor: UserActor,
    key: string,
    input: CopyTemplateDto,
    idempotencyKey: string | undefined,
    requestId: string,
  ) {
    requireWeb(actor);
    const t = this.system(key);
    return this.transfer.copy(
      actor,
      input.title ?? t.title,
      t.bundle,
      `templates.system:${key}:copy`,
      { key, title: input.title ?? t.title },
      idempotencyKey,
      requestId,
    );
  }
  async create(
    actor: UserActor,
    projectId: number,
    input: CreateTemplateDto,
    requestId: string,
  ): Promise<TemplateDto> {
    requireWeb(actor);
    const bundle = await this.transfer.projectBundle(
      actor,
      projectId,
      input.revisionId,
      input.includeContext,
      input.includeAnnotations,
    );
    const bytes = await exportBundle(
      bundle,
      input.includeContext || input.includeAnnotations ? 'project' : 'document',
      input.includeContext,
    );
    await checkOwnerQuota(this.db.manager, actor.userId, [
      { sha256: createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.length },
    ]);
    const stored = await this.storage.put(actor.userId, bytes);
    return this.db.transaction(async (manager) => {
      // Serialize archive quotas for this owner without tying template lifetime to a source project.
      await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `templates:${actor.userId}`,
      ]);
      await this.projects.ownedProject(manager, actor, projectId, true);
      const [usage]: { count: number; bytes: string }[] = await manager.query(
        'SELECT count(*)::int AS count,COALESCE(sum(b.size_bytes),0)::text AS bytes FROM template_versions t JOIN blobs b ON b.id=t.archive_blob_id AND b.owner_id=t.owner_id WHERE t.owner_id=$1',
        [actor.userId],
      );
      if (usage!.count >= 100 || Number(usage!.bytes) + stored.sizeBytes > 256 * 1024 * 1024)
        throw new HttpException(
          {
            code: 'TEMPLATE_QUOTA_EXCEEDED',
            message: 'At most 100 template versions / 256 MiB per owner',
          },
          429,
        );
      await publishBlobs(manager, actor.userId, [{ ...stored, mediaType: 'application/zip' }]);
      const blob = await manager.findOneByOrFail(Blob, {
        ownerId: actor.userId,
        sha256: stored.sha256,
      });
      const row = await manager.save(
        TemplateVersion,
        manager.create(TemplateVersion, {
          ownerId: actor.userId,
          archiveBlobId: blob.id,
          title: input.title,
          description: input.description ?? '',
          includeContext: input.includeContext,
        }),
      );
      await this.audit(manager, actor, projectId, 'template.created', requestId);
      return this.dto(row, blob.sizeBytes);
    });
  }
  async list(actor: UserActor, limit: number, cursor?: number): Promise<TemplateListDto> {
    requireWeb(actor);
    const rows = await this.db.manager.find(TemplateVersion, {
      where: { ownerId: actor.userId, ...(cursor ? { id: LessThan(cursor) } : {}) },
      order: { id: 'DESC' },
      take: limit + 1,
    });
    const items: TemplateDto[] = [];
    for (const row of rows.slice(0, limit)) {
      const blob = await this.db.manager.findOneByOrFail(Blob, {
        id: row.archiveBlobId,
        ownerId: actor.userId,
      });
      items.push(this.dto(row, blob.sizeBytes));
    }
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
  }
  async get(actor: UserActor, id: number) {
    requireWeb(actor);
    const t = await this.owned(this.db.manager, actor, id);
    return this.preview(t.title, t.description, t.includeContext, await this.bundle(t));
  }
  async download(actor: UserActor, id: number) {
    requireWeb(actor);
    return this.archive(await this.owned(this.db.manager, actor, id));
  }
  async file(actor: UserActor, id: number, path: string) {
    requireWeb(actor);
    return this.bundleFile(await this.bundle(await this.owned(this.db.manager, actor, id)), path);
  }
  async copy(
    actor: UserActor,
    id: number,
    input: CopyTemplateDto,
    key: string | undefined,
    requestId: string,
  ) {
    requireWeb(actor);
    key = requireIdempotencyKey(key);
    const t = await this.owned(this.db.manager, actor, id);
    return this.transfer.copy(
      actor,
      input.title ?? t.title,
      await this.bundle(t),
      `templates:${id}:copy`,
      { id, title: input.title ?? t.title },
      key,
      requestId,
      async (manager) => {
        await this.owned(manager, actor, id, true);
      },
    );
  }
  async remove(actor: UserActor, id: number, requestId: string) {
    requireWeb(actor);
    await this.db.transaction(async (manager) => {
      await this.owned(manager, actor, id, true);
      await manager.delete(TemplateVersion, { id, ownerId: actor.userId });
      await this.audit(manager, actor, null, 'template.deleted', requestId);
    });
  }
  async createShare(
    actor: UserActor,
    id: number,
    days: number,
    requestId: string,
  ): Promise<CreatedTemplateShareDto> {
    requireWeb(actor);
    const token = randomBytes(32).toString('base64url');
    return this.db.transaction(async (manager) => {
      await this.owned(manager, actor, id, true);
      if (
        (await manager.countBy(TemplateShare, {
          templateId: id,
          revokedAt: IsNull(),
          expiresAt: MoreThan(new Date()),
        })) >= 30
      )
        throw new HttpException(
          {
            code: 'SHARE_QUOTA_EXCEEDED',
            message: 'At most 30 active shares per template version',
          },
          429,
        );
      const share = await manager.save(
        TemplateShare,
        manager.create(TemplateShare, {
          templateId: id,
          secretHash: contentHash(Buffer.from(token)),
          expiresAt: new Date(Date.now() + days * 86400000),
          revokedAt: null,
        }),
      );
      await this.audit(manager, actor, null, 'template.shared', requestId);
      return {
        ...this.shareDto(share),
        token,
        shareUrl: `${this.config.publicWebUrl}/templates/shared#${token}`,
      };
    });
  }
  async shares(
    actor: UserActor,
    id: number,
    limit: number,
    cursor?: number,
  ): Promise<TemplateShareListDto> {
    requireWeb(actor);
    await this.owned(this.db.manager, actor, id);
    const rows = await this.db.manager.find(TemplateShare, {
      where: { templateId: id, ...(cursor ? { id: LessThan(cursor) } : {}) },
      order: { id: 'DESC' },
      take: limit + 1,
    });
    const items = rows.slice(0, limit).map((row) => this.shareDto(row));
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
  }
  async revoke(actor: UserActor, id: number, shareId: number, requestId: string) {
    requireWeb(actor);
    await this.db.transaction(async (manager) => {
      await this.owned(manager, actor, id, true);
      const row = await manager.findOneBy(TemplateShare, { id: shareId, templateId: id });
      if (!row) throw new NotFoundException('Share not found');
      if (!row.revokedAt) {
        await manager.update(TemplateShare, { id: shareId }, { revokedAt: new Date() });
        await this.audit(manager, actor, null, 'template.share_revoked', requestId);
      }
    });
  }
  async sharedPreview(token: string | undefined) {
    const { template } = await this.shared(this.db.manager, token);
    return this.preview(
      template.title,
      template.description,
      template.includeContext,
      await this.bundle(template),
    );
  }
  async sharedDownload(token: string | undefined) {
    return this.archive((await this.shared(this.db.manager, token)).template);
  }
  async sharedFile(token: string | undefined, path: string) {
    return this.bundleFile(
      await this.bundle((await this.shared(this.db.manager, token)).template),
      path,
    );
  }
  async sharedCopy(
    actor: UserActor,
    token: string | undefined,
    input: CopyTemplateDto,
    key: string | undefined,
    requestId: string,
  ) {
    requireWeb(actor);
    key = requireIdempotencyKey(key);
    const { template, share } = await this.shared(this.db.manager, token);
    return this.transfer.copy(
      actor,
      input.title ?? template.title,
      await this.bundle(template),
      `template-shares:${share.id}:copy`,
      { shareId: share.id, title: input.title ?? template.title },
      key,
      requestId,
      async (manager) => {
        await this.shared(manager, token, true);
      },
    );
  }
  private async shared(manager: EntityManager, token: string | undefined, lock = false) {
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token))
      throw new NotFoundException('Shared template not found');
    const share = await manager.findOneBy(TemplateShare, {
      secretHash: contentHash(Buffer.from(token)),
      revokedAt: IsNull(),
      expiresAt: MoreThan(new Date()),
    });
    if (!share) throw new NotFoundException('Shared template not found');
    const template = await manager.findOne(TemplateVersion, {
      where: { id: share.templateId },
      ...(lock ? { lock: { mode: 'pessimistic_read' as const } } : {}),
    });
    if (!template) throw new NotFoundException('Shared template not found');
    const owner = await manager.findOneBy(User, { id: template.ownerId });
    if (!owner?.emailVerifiedAt) throw new NotFoundException('Shared template not found');
    if (lock) {
      const active = await manager.findOne(TemplateShare, {
        where: {
          id: share.id,
          templateId: template.id,
          revokedAt: IsNull(),
          expiresAt: MoreThan(new Date()),
        },
        lock: { mode: 'pessimistic_read' },
      });
      if (!active) throw new NotFoundException('Shared template not found');
    }
    return { template, share };
  }
  private async owned(manager: EntityManager, actor: UserActor, id: number, lock = false) {
    const row = await manager.findOne(TemplateVersion, {
      where: { id, ownerId: actor.userId },
      ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    });
    if (!row) throw new NotFoundException('Template version not found');
    return row;
  }
  private async archive(template: TemplateVersion) {
    const blob = await this.db
      .getRepository(Blob)
      .createQueryBuilder('blob')
      .addSelect('blob.storageKey')
      .where('blob.id=:id AND blob.ownerId=:owner', {
        id: template.archiveBlobId,
        owner: template.ownerId,
      })
      .getOneOrFail();
    return this.storage.read(template.ownerId, blob);
  }
  private async bundle(template: TemplateVersion) {
    return importBundle(await this.archive(template));
  }
  private bundleFile(bundle: TransferBundle, path: string) {
    const file = bundle.files.find((f) => f.path === path);
    if (!file) throw new NotFoundException('File not in this template');
    return file.bytes;
  }
  private preview(
    title: string,
    description: string,
    includeContext: boolean,
    bundle: TransferBundle,
  ): TemplatePreviewDto {
    return {
      title,
      description,
      includeContext,
      entrypoint: bundle.entrypoint,
      contextText: bundle.contextText,
      annotationCount: bundle.annotations?.length ?? 0,
      directories: bundle.directories ?? [],
      files: bundle.files.map((f) => ({
        path: f.path,
        contentKind: f.contentKind,
        mediaType: f.mediaType,
        sizeBytes: f.bytes.length,
        sha256: contentHash(f.bytes),
      })),
      materials: bundle.materials.map((m, index) => ({
        index,
        name: m.name,
        filename: m.filename,
        mediaType: m.mediaType,
        sizeBytes: m.bytes.length,
        sha256: contentHash(m.bytes),
      })),
    };
  }
  private dto(row: TemplateVersion, sizeBytes: number): TemplateDto {
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      includeContext: row.includeContext,
      sizeBytes,
      createdAt: row.createdAt.toISOString(),
    };
  }
  private shareDto(row: TemplateShare): TemplateShareDto {
    return {
      id: row.id,
      expiresAt: row.expiresAt.toISOString(),
      revokedAt: row.revokedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  }
  private async audit(
    manager: EntityManager,
    actor: UserActor,
    projectId: number | null,
    action: string,
    requestId: string,
  ) {
    await manager.insert(AuditEvent, {
      projectId,
      actorId: actor.userId,
      credentialId: actor.credentialId,
      channel: actor.channel,
      action,
      requestId,
    });
  }
}
