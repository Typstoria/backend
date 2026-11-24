import {
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { DataSource, IsNull, LessThan, type EntityManager } from 'typeorm';
import { requireProject, requireScope, requireWeb } from '../../common/actor/access-policy';
import type { UserActor } from '../../common/actor/actor';
import { BlobStorage } from '../files/infrastructure/blob-storage';
import { Blob } from '../files/infrastructure/persistence/entities/blob.entity';
import { Project } from '../projects/infrastructure/persistence/entities/project.entity';
import type { TextChange } from '../projects/domain/text-changes';
import { ProjectRevision } from '../revisions/infrastructure/persistence/entities/project-revision.entity';
import { SnapshotFile } from '../revisions/infrastructure/persistence/entities/snapshot-file.entity';
import { AuditEvent } from '../audit/infrastructure/persistence/entities/audit-event.entity';
import { Annotation } from './annotation.entity';
import { locateAnchor, splitsSurrogate, type TextAnchor } from './annotation-policy';
import type {
  AnnotationDto,
  AnnotationListDto,
  CreateAnnotationDto,
  UpdateAnnotationDto,
} from './annotation.dto';

@Injectable()
export class AnnotationsService {
  constructor(
    private readonly db: DataSource,
    private readonly storage: BlobStorage,
  ) {}
  async list(
    actor: UserActor,
    projectId: number,
    limit = 20,
    cursor?: number,
    revisionId?: number,
  ): Promise<AnnotationListDto> {
    requireScope(actor, 'annotations:read', 'documents:read');
    const project = await this.owned(this.db.manager, actor, projectId);
    const viewed = revisionId ?? project.currentRevisionId;
    const revision = await this.revision(this.db.manager, projectId, viewed);
    const rows = await this.db.manager.find(Annotation, {
      where: { projectId, ...(cursor ? { id: LessThan(cursor) } : {}) },
      order: { id: 'DESC' },
      take: limit + 1,
    });
    const texts = new Map<number, { content: string; sha256: string } | undefined>();
    const items: AnnotationDto[] = [];
    for (const annotation of rows.slice(0, limit)) {
      if (!texts.has(annotation.fileId))
        texts.set(
          annotation.fileId,
          await this.text(
            this.db.manager,
            actor,
            projectId,
            revision.snapshotId,
            annotation.fileId,
          ),
        );
      const file = texts.get(annotation.fileId);
      items.push({
        id: annotation.id,
        projectId,
        revisionId: annotation.revisionId,
        fileId: annotation.fileId,
        viewedRevisionId: viewed,
        anchor: annotation.anchor,
        body: annotation.body,
        status: annotation.status,
        version: annotation.version,
        creatorId: annotation.creatorId,
        channel: annotation.channel,
        createdAt: annotation.createdAt.toISOString(),
        position: locateAnchor(
          annotation.anchor,
          file?.content,
          file?.sha256 === annotation.sourceSha256,
        ),
      });
    }
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
  }
  async create(
    actor: UserActor,
    projectId: number,
    input: CreateAnnotationDto,
    requestId: string,
  ): Promise<{ id: number; version: number }> {
    requireWeb(actor);
    return this.db.transaction(async (manager) => {
      await this.owned(manager, actor, projectId, true);
      await this.check(manager, actor, projectId, input.revisionId, [
        { type: 'createAnnotation', anchor: input.anchor, body: input.body },
      ]);
      const result = await this.apply(
        manager,
        actor,
        projectId,
        input.revisionId,
        [{ type: 'createAnnotation', anchor: input.anchor, body: input.body }],
        requestId,
      );
      return result[0]!;
    });
  }
  async update(
    actor: UserActor,
    projectId: number,
    id: number,
    input: UpdateAnnotationDto,
    requestId: string,
  ): Promise<{ id: number; version: number }> {
    requireWeb(actor);
    return this.db.transaction(async (manager) => {
      await this.owned(manager, actor, projectId, true);
      const annotation = await manager.findOneBy(Annotation, { id, projectId });
      if (!annotation) throw new NotFoundException('Annotation not found');
      this.version(annotation, input.expectedAnnotationVersion);
      if (input.anchor !== undefined || input.revisionId !== undefined) {
        if (!input.anchor || input.revisionId === undefined)
          throw new UnprocessableEntityException('Reanchor requires both anchor and revisionId');
        annotation.sourceSha256 = await this.checkAnchor(
          manager,
          actor,
          projectId,
          input.revisionId,
          input.anchor,
        );
        annotation.sourcePath = null;
        annotation.anchor = input.anchor;
        annotation.revisionId = input.revisionId;
        annotation.fileId = input.anchor.fileId;
      }
      if (input.body !== undefined) annotation.body = input.body;
      if (input.status !== undefined) annotation.status = input.status;
      annotation.version++;
      await manager.save(Annotation, annotation);
      await this.audit(manager, actor, projectId, requestId);
      return { id, version: annotation.version };
    });
  }
  async remove(
    actor: UserActor,
    projectId: number,
    id: number,
    version: number,
    requestId: string,
  ): Promise<void> {
    requireWeb(actor);
    await this.db.transaction(async (manager) => {
      await this.owned(manager, actor, projectId, true);
      const annotation = await manager.findOneBy(Annotation, { id, projectId });
      if (!annotation) throw new NotFoundException('Annotation not found');
      this.version(annotation, version);
      await manager.delete(Annotation, { id, projectId });
      await this.audit(manager, actor, projectId, requestId);
    });
  }
  async check(
    manager: EntityManager,
    actor: UserActor,
    projectId: number,
    revisionId: number,
    operations: readonly TextChange[],
  ): Promise<void> {
    const relevant = operations.filter(
      (op) => op.type === 'createAnnotation' || op.type === 'resolveAnnotation',
    );
    if (!relevant.length) return;
    requireScope(actor, 'annotations:read', 'documents:read');
    await this.owned(manager, actor, projectId);
    const creates = relevant.filter((op) => op.type === 'createAnnotation').length;
    if ((await manager.countBy(Annotation, { projectId })) + creates > 1000)
      throw new HttpException(
        { code: 'ANNOTATION_QUOTA', message: 'At most 1000 annotations per project' },
        429,
      );
    const seen = new Set<number>();
    for (const op of relevant) {
      if (op.type === 'createAnnotation')
        await this.checkAnchor(manager, actor, projectId, revisionId, op.anchor);
      else if (op.type === 'resolveAnnotation') {
        if (seen.has(op.annotationId))
          throw new UnprocessableEntityException('Resolve an annotation only once per batch');
        seen.add(op.annotationId);
        const row = await manager.findOneBy(Annotation, { id: op.annotationId, projectId });
        if (!row) throw new NotFoundException('Annotation not found');
        this.version(row, op.expectedAnnotationVersion);
      }
    }
  }
  async apply(
    manager: EntityManager,
    actor: UserActor,
    projectId: number,
    revisionId: number,
    operations: readonly TextChange[],
    requestId: string,
    originChannel = actor.channel,
  ) {
    await this.check(manager, actor, projectId, revisionId, operations);
    const results: { id: number; version: number }[] = [];
    for (const op of operations) {
      if (op.type === 'createAnnotation') {
        const sourceSha256 = await this.checkAnchor(
          manager,
          actor,
          projectId,
          revisionId,
          op.anchor,
        );
        const row = await manager.save(
          Annotation,
          manager.create(Annotation, {
            projectId,
            fileId: op.anchor.fileId,
            revisionId,
            sourceSha256,
            anchor: op.anchor,
            body: op.body,
            status: 'active',
            version: 1,
            creatorId: actor.userId,
            channel: originChannel,
          }),
        );
        results.push({ id: row.id, version: 1 });
      } else if (op.type === 'resolveAnnotation') {
        await manager.update(
          Annotation,
          { id: op.annotationId, projectId, version: op.expectedAnnotationVersion },
          { status: 'resolved', version: op.expectedAnnotationVersion + 1 },
        );
        results.push({ id: op.annotationId, version: op.expectedAnnotationVersion + 1 });
      }
    }
    if (results.length) await this.audit(manager, actor, projectId, requestId);
    return results;
  }
  private async checkAnchor(
    manager: EntityManager,
    actor: UserActor,
    projectId: number,
    revisionId: number,
    anchor: TextAnchor,
  ): Promise<string> {
    const revision = await this.revision(manager, projectId, revisionId);
    const file = await this.text(manager, actor, projectId, revision.snapshotId, anchor.fileId);
    if (
      !file ||
      anchor.start >= anchor.end ||
      anchor.end > file.content.length ||
      file.content.slice(anchor.start, anchor.end) !== anchor.quote ||
      splitsSurrogate(file.content, anchor.start) ||
      splitsSurrogate(file.content, anchor.end) ||
      !file.content.slice(0, anchor.start).endsWith(anchor.prefix) ||
      !file.content.slice(anchor.end).startsWith(anchor.suffix)
    )
      throw new UnprocessableEntityException({
        code: 'INVALID_ANNOTATION_ANCHOR',
        message: 'Anchor must exactly match the selected text and context in this revision',
      });
    return file.sha256;
  }
  private async text(
    manager: EntityManager,
    actor: UserActor,
    projectId: number,
    snapshotId: number,
    fileId: number,
  ) {
    const file = await manager.findOneBy(SnapshotFile, {
      snapshotId,
      projectId,
      fileId,
      ownerId: actor.userId,
      contentKind: 'text',
    });
    if (!file) return;
    const blob = await manager
      .getRepository(Blob)
      .createQueryBuilder('blob')
      .addSelect('blob.storageKey')
      .where('blob.id=:id AND blob.ownerId=:owner', { id: file.blobId, owner: actor.userId })
      .getOneOrFail();
    return {
      content: (await this.storage.read(actor.userId, blob)).toString('utf8'),
      sha256: blob.sha256,
    };
  }
  private async revision(manager: EntityManager, projectId: number, id: number) {
    const revision = await manager.findOneBy(ProjectRevision, { id, projectId });
    if (!revision) throw new NotFoundException('Revision not found');
    return revision;
  }
  private async owned(manager: EntityManager, actor: UserActor, id: number, lock = false) {
    requireProject(actor, id);
    const project = await manager.findOne(Project, {
      where: { id, ownerId: actor.userId, deletedAt: IsNull() },
      ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    });
    if (!project) throw new NotFoundException('Project not found');
    return project;
  }
  private version(annotation: Annotation, version: number) {
    if (annotation.version !== version)
      throw new ConflictException({
        code: 'ANNOTATION_VERSION_CONFLICT',
        message: 'Reload the annotation before modifying it',
        details: { currentAnnotationVersion: annotation.version },
      });
  }
  private async audit(
    manager: EntityManager,
    actor: UserActor,
    projectId: number,
    requestId: string,
  ) {
    await manager.insert(AuditEvent, {
      projectId,
      actorId: actor.userId,
      credentialId: actor.credentialId,
      channel: actor.channel,
      action: 'annotation.changed',
      requestId,
    });
  }
}
