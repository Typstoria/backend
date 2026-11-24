import { checkOwnerQuota, publishBlobs } from '../files/infrastructure/owner-quota';
import { BadRequestException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, In, type EntityManager } from 'typeorm';
import type { UserActor } from '../../common/actor/actor';
import { requireScope, requireWeb } from '../../common/actor/access-policy';
import { BlobStorage, type StoredBlob } from '../files/infrastructure/blob-storage';
import { Blob } from '../files/infrastructure/persistence/entities/blob.entity';
import { ProjectsService } from '../projects/application/projects.service';
import { ProjectRevision } from '../revisions/infrastructure/persistence/entities/project-revision.entity';
import { ProjectSnapshot } from '../revisions/infrastructure/persistence/entities/project-snapshot.entity';
import { readSnapshotFiles } from '../projects/infrastructure/persistence/read-snapshot-files';
import { readMaterials } from '../context/material-draft';
import { MaterialVersion } from '../context/material-version.entity';
import { IdempotencyRecord } from '../projects/infrastructure/persistence/entities/idempotency-record.entity';
import {
  checkIdempotencyPayload,
  mutationPayloadHash,
  requireIdempotencyKey,
} from '../projects/domain/idempotency';
import { reserveProject, writeInitialRevision } from '../projects/infrastructure/create-project';
import { projectAnnotations, restoreAnnotations } from './project-annotations';
import type { TextSnapshot } from '../projects/domain/text-changes';
import { AuditEvent } from '../audit/infrastructure/persistence/entities/audit-event.entity';
import {
  contentHash,
  exportBundle,
  importBundle,
  type TransferBundle,
  type TransferProfile,
  validateBundle,
} from './bundle';

@Injectable()
export class TransferService {
  constructor(
    private readonly db: DataSource,
    private readonly projects: ProjectsService,
    private readonly storage: BlobStorage,
  ) {}
  async projectBundle(
    actor: UserActor,
    projectId: number,
    revisionId: number | undefined,
    includeContext: boolean,
    includeAnnotations = false,
  ): Promise<TransferBundle> {
    requireScope(actor, 'documents:read');
    if (includeContext) requireScope(actor, 'context:read');
    if (includeAnnotations) requireScope(actor, 'annotations:read');
    const project = await this.projects.ownedProject(this.db.manager, actor, projectId);
    const revision = await this.db.manager.findOneBy(ProjectRevision, {
      id: revisionId ?? project.currentRevisionId,
      projectId,
    });
    if (!revision) throw new NotFoundException('Revision not found');
    const snapshot = await this.db.manager.findOneByOrFail(ProjectSnapshot, {
      id: revision.snapshotId,
      projectId,
    });
    const files = await readSnapshotFiles(this.db.manager, projectId, snapshot.id, actor.userId);
    const read = async (blobId: number) => {
      const blob = await this.db
        .getRepository(Blob)
        .createQueryBuilder('blob')
        .addSelect('blob.storageKey')
        .where('blob.id=:id AND blob.ownerId=:owner', { id: blobId, owner: actor.userId })
        .getOneOrFail();
      return this.storage.read(actor.userId, blob);
    };
    const bundle: TransferBundle = {
      entrypoint: files.find((f) => f.fileId === snapshot.mainFileId)!.path,
      contextText: includeContext ? snapshot.contextText : '',
      directories: [...snapshot.directories],
      files: [],
      materials: [],
    };
    for (const f of files)
      bundle.files.push({
        path: f.path,
        contentKind: f.contentKind,
        mediaType: f.mediaType,
        bytes: await read(f.blobId!),
      });
    if (includeContext)
      for (const m of await readMaterials(this.db.manager, projectId, snapshot.id)) {
        const version = await this.db.manager.findOneByOrFail(MaterialVersion, {
          id: m.versionId,
          projectId,
        });
        bundle.materials.push({
          name: m.name,
          filename: version.filename,
          mediaType: version.mediaType,
          bytes: await read(version.blobId),
        });
      }
    if (includeAnnotations)
      bundle.annotations = await projectAnnotations(this.db.manager, projectId, snapshot.id);
    validateBundle(bundle);
    return bundle;
  }
  async export(
    actor: UserActor,
    projectId: number,
    revisionId: number | undefined,
    profile: TransferProfile,
    includeAnnotations: boolean,
  ) {
    if (profile !== 'project' && includeAnnotations)
      throw new BadRequestException('Annotations require the project export profile');
    return exportBundle(
      await this.projectBundle(
        actor,
        projectId,
        revisionId,
        profile === 'project',
        includeAnnotations,
      ),
      profile,
    );
  }
  async import(
    actor: UserActor,
    title: string,
    archive: Buffer,
    entrypoint: string | undefined,
    key: string | undefined,
    requestId: string,
  ) {
    requireWeb(actor);
    key = requireIdempotencyKey(key);
    const payload = { archiveSha256: contentHash(archive), entrypoint: entrypoint ?? null, title };
    const existing = await this.replay(actor, 'projects.import', key, mutationPayloadHash(payload));
    if (existing) return existing;
    const bundle = await importBundle(archive, entrypoint);
    return this.copy(actor, title, bundle, 'projects.import', payload, key, requestId);
  }
  async copy(
    actor: UserActor,
    title: string,
    bundle: TransferBundle,
    operation: string,
    payload: object,
    key: string | undefined,
    requestId: string,
    authorize?: (manager: EntityManager) => Promise<void>,
  ) {
    requireWeb(actor);
    key = requireIdempotencyKey(key);
    validateBundle(bundle);
    const payloadHash = mutationPayloadHash(payload);
    const existing = await this.replay(actor, operation, key, payloadHash);
    if (existing) return existing;
    await checkOwnerQuota(
      this.db.manager,
      actor.userId,
      [...bundle.files, ...bundle.materials].map((item) => ({
        sha256: contentHash(item.bytes),
        sizeBytes: item.bytes.length,
      })),
      Buffer.byteLength(bundle.contextText),
      1,
    );
    const staged = new Map<string, StoredBlob>();
    for (const item of [...bundle.files, ...bundle.materials]) {
      const hash = contentHash(item.bytes);
      if (!staged.has(hash)) staged.set(hash, await this.storage.put(actor.userId, item.bytes));
    }
    return this.db.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `${operation}:${actor.credentialId}:${key}`,
      ]);
      if (authorize) await authorize(manager);
      const previous = await manager.findOneBy(IdempotencyRecord, {
        sessionId: actor.credentialId,
        operation,
        key,
      });
      if (previous) {
        await this.projects.ownedProject(manager, actor, previous.projectId);
        checkIdempotencyPayload(previous.payloadHash, payloadHash);
        return previous.result;
      }
      // Use the same owner lock as ordinary material staging to enforce the combined quota.
      if (bundle.materials.length) {
        await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          `materials:${actor.userId}`,
        ]);
        const [usage]: { count: number; bytes: string }[] = await manager.query(
          'SELECT count(*)::int AS count,COALESCE(sum(size_bytes),0)::text AS bytes FROM material_versions WHERE owner_id=$1',
          [actor.userId],
        );
        if (
          usage!.count + bundle.materials.length > 400 ||
          Number(usage!.bytes) + bundle.materials.reduce((n, m) => n + m.bytes.length, 0) >
            256 * 1024 * 1024
        )
          throw new HttpException(
            { code: 'MATERIAL_QUOTA_EXCEEDED', message: 'Material version quota exceeded' },
            429,
          );
      }
      const project = await reserveProject(manager, actor.userId, title);
      await publishBlobs(
        manager,
        actor.userId,
        [...staged.values()].map((blob) => ({ ...blob, mediaType: 'application/octet-stream' })),
      );
      const blobs = await manager.findBy(Blob, {
        ownerId: actor.userId,
        sha256: In([...staged.keys()]),
      });
      const byHash = new Map(blobs.map((b) => [b.sha256, b]));
      const draft: TextSnapshot = {
        mainFileId: -(bundle.files.findIndex((f) => f.path === bundle.entrypoint) + 1),
        contextText: bundle.contextText,
        directories: bundle.directories ?? [],
        files: bundle.files.map((f, index) => {
          const blob = byHash.get(contentHash(f.bytes))!;
          return {
            fileId: -(index + 1),
            path: f.path,
            contentKind: f.contentKind,
            mediaType: f.mediaType,
            blobId: blob.id,
            sha256: blob.sha256,
            sizeBytes: blob.sizeBytes,
          };
        }),
        materials: [],
      };
      for (const material of bundle.materials) {
        const blob = byHash.get(contentHash(material.bytes))!;
        const version = await manager.save(
          MaterialVersion,
          manager.create(MaterialVersion, {
            projectId: project.id,
            ownerId: actor.userId,
            blobId: blob.id,
            filename: material.filename,
            mediaType: material.mediaType,
            sha256: blob.sha256,
            sizeBytes: blob.sizeBytes,
            status: 'pending',
            errorCode: null,
            parserFingerprint: null,
          }),
        );
        draft.materials!.push({
          materialId: version.id,
          versionId: version.id,
          name: material.name,
          sha256: blob.sha256,
          sizeBytes: blob.sizeBytes,
          mediaType: material.mediaType,
        });
      }
      const result = await writeInitialRevision(
        manager,
        actor,
        project,
        draft,
        new Map(),
        operation === 'projects.import' ? 'import' : 'template',
        operation === 'projects.import' ? 'Imported project' : 'Copied template',
      );
      if (bundle.annotations?.length) {
        const revision = await manager.findOneByOrFail(ProjectRevision, { id: result.revisionId });
        await restoreAnnotations(
          manager,
          bundle.annotations,
          project.id,
          result.revisionId,
          revision.snapshotId,
          actor.userId,
        );
      }
      await manager.insert(AuditEvent, {
        projectId: project.id,
        actorId: actor.userId,
        credentialId: actor.credentialId,
        channel: actor.channel,
        action: operation === 'projects.import' ? 'project.imported' : 'template.copied',
        requestId,
      });
      await manager.insert(IdempotencyRecord, {
        sessionId: actor.credentialId,
        operation,
        key,
        payloadHash,
        projectId: project.id,
        result,
      });
      return result;
    });
  }
  private async replay(actor: UserActor, operation: string, key: string, payloadHash: string) {
    const previous = await this.db.manager.findOneBy(IdempotencyRecord, {
      sessionId: actor.credentialId,
      operation,
      key,
    });
    if (!previous) return null;
    await this.projects.ownedProject(this.db.manager, actor, previous.projectId);
    checkIdempotencyPayload(previous.payloadHash, payloadHash);
    return previous.result;
  }
}
