import { isDeepStrictEqual } from 'node:util';
import { ConflictException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, In, LessThan, type EntityManager } from 'typeorm';
import type { UserActor } from '../../common/actor/actor';
import { requireWeb } from '../../common/actor/access-policy';
import { ProjectsService } from '../projects/application/projects.service';
import { bundleEntries } from '../transfer/bundle';
import { projectAnnotations } from '../transfer/project-annotations';
import { TransferService } from '../transfer/transfer.service';
import { ProjectRevision } from '../revisions/infrastructure/persistence/entities/project-revision.entity';
import { AuditEvent } from '../audit/infrastructure/persistence/entities/audit-event.entity';
import { BackupTarget, BackupRun, GithubConnection } from './backup.entities';
import { GithubApi } from './github-api';
import { GithubConnections } from './github-connections.service';
import { backupBranch } from './github-policy';
import type {
  BackupRunDto,
  BackupRunListDto,
  BackupTargetDto,
  ConfigureBackupDto,
} from './backup.dto';

@Injectable()
export class BackupService {
  constructor(
    private readonly db: DataSource,
    private readonly projects: ProjectsService,
    private readonly transfer: TransferService,
    private readonly github: GithubApi,
    private readonly connections: GithubConnections,
  ) {}
  async contents(
    actor: UserActor,
    projectId: number,
    includeContext: boolean,
    includeAnnotations: boolean,
  ) {
    requireWeb(actor);
    const project = await this.projects.ownedProject(this.db.manager, actor, projectId);
    const bundle = await this.transfer.projectBundle(
      actor,
      projectId,
      project.currentRevisionId,
      includeContext,
      includeAnnotations,
    );
    this.safePaths(bundle.files.map((f) => f.path));
    return {
      revisionId: project.currentRevisionId,
      includeContext,
      includeAnnotations,
      entrypoint: bundle.entrypoint,
      files: bundle.files.map((f) => f.path),
      materials: bundle.materials.map((m) => m.name),
      annotationCount: bundle.annotations?.length ?? 0,
      sizeBytes: bundleEntries(
        bundle,
        includeContext || includeAnnotations ? 'project' : 'document',
        includeContext,
      ).reduce((total, entry) => total + entry.bytes.length, 0),
    };
  }
  async get(actor: UserActor, projectId: number): Promise<BackupTargetDto | null> {
    requireWeb(actor);
    await this.projects.ownedProject(this.db.manager, actor, projectId);
    const row = await this.db.manager.findOneBy(BackupTarget, { projectId, ownerId: actor.userId });
    return row ? this.targetDto(row) : null;
  }
  async configure(
    actor: UserActor,
    projectId: number,
    input: ConfigureBackupDto,
    requestId: string,
  ): Promise<BackupTargetDto> {
    requireWeb(actor);
    backupBranch(input.branch, input.existingBranch);
    const directory = input.existingBranch ? `typstoria-project-${projectId}` : null;
    await this.projects.ownedProject(this.db.manager, actor, projectId);
    let credentials: Awaited<ReturnType<GithubConnections['credentials']>>,
      repository: Awaited<ReturnType<GithubApi['repository']>>;
    try {
      credentials = await this.connections.credentials(actor.userId);
      repository = await this.github.repository(
        credentials.token,
        credentials.connection.installationId!,
        input.repositoryId,
      );
    } catch (error) {
      throw this.connections.httpError(error);
    }
    if (!repository.private && !input.acknowledgePublicRepository)
      throw new ConflictException({
        code: 'PUBLIC_REPOSITORY_ACK_REQUIRED',
        message:
          'This repository is public. Explicitly acknowledge publishing the selected document contents.',
      });
    await this.contents(actor, projectId, input.includeContext, input.includeAnnotations);
    const existing = await this.db.manager.findOneBy(BackupTarget, {
      projectId,
      ownerId: actor.userId,
    });
    const same =
      existing?.repositoryId === repository.id &&
      existing.branch === input.branch &&
      existing.directory === directory &&
      existing.installationId === credentials.connection.installationId;
    if (!existing || !same) {
      const token = await this.github.installationToken(
        credentials.connection.installationId!,
        repository.id,
      );
      const head = await this.github.head(token, repository.full_name, input.branch);
      if (directory && !head)
        throw new ConflictException({
          code: 'BACKUP_BRANCH_MISSING',
          message: 'Choose an existing branch',
        });
      if (
        directory &&
        head &&
        (await this.github.projectTree(token, repository.full_name, head, directory)).entry
      )
        throw new ConflictException({
          code: 'BACKUP_DIRECTORY_EXISTS',
          message: 'Choose a branch without this project directory',
        });
      if (!directory && head)
        throw new ConflictException({
          code: 'BACKUP_BRANCH_EXISTS',
          message: 'Choose a new dedicated backup branch',
        });
    }

    return this.db.transaction(async (manager) => {
      const project = await this.projects.ownedProject(manager, actor, projectId, true);
      const connection = await manager.findOneBy(GithubConnection, {
        ownerId: actor.userId,
        connected: true,
        installationId: credentials.connection.installationId!,
      });
      if (!connection) throw new ConflictException('GitHub connection changed; reconnect');
      let target = await manager.findOneBy(BackupTarget, { projectId, ownerId: actor.userId });
      if (target && input.expectedVersion !== target.version)
        throw new ConflictException({
          code: 'BACKUP_VERSION_CONFLICT',
          message: 'Reload the current backup configuration',
        });
      const sameDestination =
        target?.repositoryId === repository.id &&
        target.branch === input.branch &&
        target.directory === directory &&
        target.installationId === connection.installationId;
      const changed =
        !!target &&
        (!sameDestination ||
          target.includeContext !== input.includeContext ||
          target.includeAnnotations !== input.includeAnnotations);
      if (changed && sameDestination)
        throw new ConflictException({
          code: 'BACKUP_NEW_BRANCH_REQUIRED',
          message:
            'Use a new branch when changing included context or annotations; existing remote history is retained',
        });
      if (!target || changed) {
        const revision = await manager.findOneByOrFail(ProjectRevision, {
          id: project.currentRevisionId,
          projectId,
        });
        if (target)
          await manager.update(
            BackupRun,
            { projectId, targetVersion: target.version, status: In(['queued', 'running']) },
            {
              status: 'cancelled',
              errorCode: 'CONFIGURATION_CHANGED',
              leaseToken: null,
              leaseExpiresAt: null,
              finishedAt: new Date(),
            },
          );
        target = manager.create(BackupTarget, {
          projectId,
          ownerId: actor.userId,
          installationId: connection.installationId!,
          repositoryId: repository.id,
          repositoryNodeId: repository.node_id,
          repositoryName: repository.full_name,
          repositoryPrivate: repository.private,
          branch: input.branch,
          directory,
          includeContext: input.includeContext,
          includeAnnotations: input.includeAnnotations,
          publicAcknowledged: input.acknowledgePublicRepository,
          enabled: input.enabled,
          version: (target?.version ?? 0) + 1,
          startNumber: revision.number,
          lastNumber: revision.number - 1,
          lastCommitSha: null,
          createdByCredentialId: actor.credentialId,
        });
      } else {
        Object.assign(target, {
          enabled: input.enabled,
          publicAcknowledged: input.acknowledgePublicRepository,
          repositoryName: repository.full_name,
          repositoryPrivate: repository.private,
        });
      }
      if (!input.enabled)
        await manager.update(
          BackupRun,
          { projectId, status: 'queued' },
          { status: 'cancelled', errorCode: 'BACKUP_DISABLED', finishedAt: new Date() },
        );
      try {
        await manager.save(BackupTarget, target);
      } catch (error) {
        if ((error as { code?: string }).code === '23505')
          throw new ConflictException({
            code: 'BACKUP_TARGET_IN_USE',
            message: 'This backup branch is already assigned',
          });
        throw error;
      }
      await manager.insert(AuditEvent, {
        projectId,
        actorId: actor.userId,
        credentialId: actor.credentialId,
        channel: actor.channel,
        action: input.enabled ? 'backup.enabled' : 'backup.disabled',
        requestId,
      });
      return this.targetDto(target);
    });
  }
  async disable(actor: UserActor, projectId: number, requestId: string) {
    requireWeb(actor);
    await this.db.transaction(async (manager) => {
      await this.projects.ownedProject(manager, actor, projectId, true);
      await manager.update(BackupTarget, { projectId, ownerId: actor.userId }, { enabled: false });
      await manager.update(
        BackupRun,
        { projectId, status: 'queued' },
        { status: 'cancelled', errorCode: 'BACKUP_DISABLED', finishedAt: new Date() },
      );
      await manager.insert(AuditEvent, {
        projectId,
        actorId: actor.userId,
        credentialId: actor.credentialId,
        channel: actor.channel,
        action: 'backup.disabled',
        requestId,
      });
    });
  }
  async createRun(
    actor: UserActor,
    projectId: number,
    revisionId: number | undefined,
    requestId: string,
  ): Promise<BackupRunDto> {
    requireWeb(actor);
    return this.db.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        'backup:admission',
      ]);
      const project = await this.projects.ownedProject(manager, actor, projectId, true);
      const target = await manager.findOneBy(BackupTarget, {
        projectId,
        ownerId: actor.userId,
        enabled: true,
      });
      if (!target)
        throw new ConflictException({
          code: 'BACKUP_DISABLED',
          message: 'Enable a GitHub backup target first',
        });
      const row = await manager.findOneBy(ProjectRevision, {
        projectId,
        id: revisionId ?? project.currentRevisionId,
      });
      if (!row || row.number < target.startNumber)
        throw new NotFoundException('Revision is outside this backup series');
      const job = await this.enqueue(manager, target, row, project.currentRevisionId);
      await manager.insert(AuditEvent, {
        projectId,
        actorId: actor.userId,
        credentialId: actor.credentialId,
        channel: actor.channel,
        action: 'backup.requested',
        requestId,
      });
      return this.runDto(job);
    });
  }
  async list(
    actor: UserActor,
    projectId: number,
    limit: number,
    cursor?: number,
  ): Promise<BackupRunListDto> {
    requireWeb(actor);
    await this.projects.ownedProject(this.db.manager, actor, projectId);
    const rows = await this.db.manager.find(BackupRun, {
      where: { projectId, ...(cursor ? { id: LessThan(cursor) } : {}) },
      order: { id: 'DESC' },
      take: limit + 1,
    });
    const items = rows.slice(0, limit).map((r) => this.runDto(r));
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
  }
  async run(actor: UserActor, projectId: number, id: number): Promise<BackupRunDto> {
    requireWeb(actor);
    await this.projects.ownedProject(this.db.manager, actor, projectId);
    const row = await this.db.manager.findOneBy(BackupRun, { id, projectId });
    if (!row) throw new NotFoundException('Backup run not found');
    return this.runDto(row);
  }
  async retry(actor: UserActor, projectId: number, id: number) {
    requireWeb(actor);
    await this.db.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        'backup:admission',
      ]);
      await this.projects.ownedProject(manager, actor, projectId, true);
      const target = await manager.findOneBy(BackupTarget, {
        projectId,
        ownerId: actor.userId,
        enabled: true,
      });
      const row = await manager.findOneBy(BackupRun, { id, projectId });
      if (!target || !row || row.targetVersion !== target.version)
        throw new NotFoundException('Active backup run not found');
      if (!['failed', 'conflict', 'cancelled'].includes(row.status))
        throw new ConflictException('This backup is already pending or completed');
      await this.checkAdmission(manager, target.ownerId);
      await manager.update(
        BackupRun,
        { id },
        {
          status: 'queued',
          attempts: 0,
          availableAt: new Date(),
          leaseToken: null,
          leaseExpiresAt: null,
          errorCode: null,
          finishedAt: null,
        },
      );
    });
    return this.run(actor, projectId, id);
  }
  async enqueue(
    manager: EntityManager,
    target: BackupTarget,
    revision: ProjectRevision,
    currentRevisionId: number,
  ): Promise<BackupRun> {
    const annotations =
      target.includeAnnotations && revision.id === currentRevisionId
        ? await projectAnnotations(manager, target.projectId, revision.snapshotId)
        : null;
    const latest = await manager.findOne(BackupRun, {
      where: {
        projectId: target.projectId,
        targetVersion: target.version,
        revisionId: revision.id,
      },
      order: { id: 'DESC' },
    });
    // An earlier accepted revision may already have a backup captured when it was current.
    const existing =
      latest && (!annotations || isDeepStrictEqual(annotations, latest.annotations))
        ? latest
        : null;
    if (existing && existing.status !== 'cancelled') return existing;
    await this.checkAdmission(manager, target.ownerId);
    if (existing) {
      await manager.update(
        BackupRun,
        { id: existing.id },
        {
          status: 'queued',
          attempts: 0,
          errorCode: null,
          availableAt: new Date(),
          finishedAt: null,
        },
      );
      return { ...existing, status: 'queued', attempts: 0, errorCode: null, finishedAt: null };
    }
    return manager.save(
      BackupRun,
      manager.create(BackupRun, {
        projectId: target.projectId,
        revisionId: revision.id,
        revisionNumber: revision.number,
        targetVersion: target.version,
        repositoryName: target.repositoryName,
        branch: target.branch,
        includeContext: target.includeContext,
        annotations,
        status: 'queued',
        attempts: 0,
        parentSha: null,
        commitSha: null,
        errorCode: null,
        leaseToken: null,
        leaseExpiresAt: null,
        finishedAt: null,
      }),
    );
  }
  private async checkAdmission(manager: EntityManager, ownerId: number) {
    if ((await manager.countBy(BackupRun, { status: In(['queued', 'running']) })) >= 200)
      throw new HttpException(
        { code: 'BACKUP_QUOTA', message: 'At most 200 pending backup runs' },
        429,
      );
    const ownerPending = await manager
      .getRepository(BackupRun)
      .createQueryBuilder('run')
      .innerJoin(BackupTarget, 'target', 'target.projectId=run.projectId')
      .where('target.ownerId=:owner AND run.status IN (:...active)', {
        owner: ownerId,
        active: ['queued', 'running'],
      })
      .getCount();
    if (ownerPending >= 20)
      throw new HttpException(
        { code: 'BACKUP_QUOTA', message: 'At most 20 pending backup runs per owner' },
        429,
      );
  }
  safePaths(paths: readonly string[]) {
    if (paths.some((path) => path.toLowerCase().startsWith('.github/')))
      throw new ConflictException({
        code: 'BACKUP_WORKFLOW_PATH_FORBIDDEN',
        message: 'GitHub workflow/configuration paths are excluded from document backups',
      });
  }
  private targetDto(row: BackupTarget): BackupTargetDto {
    return {
      projectId: row.projectId,
      repositoryId: row.repositoryId,
      repositoryName: row.repositoryName,
      repositoryPrivate: row.repositoryPrivate,
      branch: row.branch,
      directory: row.directory,
      includeContext: row.includeContext,
      includeAnnotations: row.includeAnnotations,
      enabled: row.enabled,
      version: row.version,
      lastCommitSha: row.lastCommitSha,
      lastSyncedRevisionNumber: row.lastNumber,
    };
  }
  private runDto(row: BackupRun): BackupRunDto {
    return {
      id: row.id,
      projectId: row.projectId,
      revisionId: row.revisionId,
      revisionNumber: row.revisionNumber,
      targetVersion: row.targetVersion,
      repositoryName: row.repositoryName,
      branch: row.branch,
      includeContext: row.includeContext,
      includeAnnotations: row.annotations !== null,
      status: row.status,
      attempts: row.attempts,
      commitSha: row.commitSha,
      errorCode: row.errorCode,
      commitUrl:
        row.status === 'succeeded' && row.commitSha
          ? `https://github.com/${row.repositoryName}/commit/${row.commitSha}`
          : null,
      createdAt: row.createdAt.toISOString(),
      finishedAt: row.finishedAt?.toISOString() ?? null,
    };
  }
}
