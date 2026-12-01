import { randomUUID } from 'node:crypto';
import { Injectable, HttpException } from '@nestjs/common';
import { DataSource, IsNull, MoreThan } from 'typeorm';
import { AppConfigService } from '../../config/app-config.service';
import { Project } from '../projects/infrastructure/persistence/entities/project.entity';
import { ProjectRevision } from '../revisions/infrastructure/persistence/entities/project-revision.entity';
import { TransferService } from '../transfer/transfer.service';
import { bundleEntries } from '../transfer/bundle';
import { User } from '../identity/infrastructure/persistence/entities/user.entity';
import { GithubApi, gitBlobSha } from './github-api';
import { GithubConnections } from './github-connections.service';
import { BackupService } from './backup.service';
import { BackupRun, BackupTarget, GithubConnection } from './backup.entities';
import { GithubError } from './github-policy';

@Injectable()
export class BackupWorker {
  private scanCursor = 0;
  constructor(
    private readonly db: DataSource,
    private readonly config: AppConfigService,
    private readonly github: GithubApi,
    private readonly connections: GithubConnections,
    private readonly backups: BackupService,
    private readonly transfer: TransferService,
  ) {}
  async poll(): Promise<void> {
    if (!this.config.github) return;
    await this.db.query(
      `UPDATE backup_runs SET status=CASE WHEN attempts<3 THEN 'queued' ELSE 'failed' END,error_code=CASE WHEN attempts<3 THEN NULL ELSE 'WORKER_LOST' END,lease_token=NULL,lease_expires_at=NULL WHERE status='running' AND lease_expires_at<now()`,
    );
    let targets = await this.db.manager.find(BackupTarget, {
      where: { enabled: true, projectId: MoreThan(this.scanCursor) },
      order: { projectId: 'ASC' },
      take: 50,
    });
    if (!targets.length) {
      this.scanCursor = 0;
      targets = await this.db.manager.find(BackupTarget, {
        where: { enabled: true },
        order: { projectId: 'ASC' },
        take: 50,
      });
    }
    if (targets.length) this.scanCursor = targets.at(-1)!.projectId;
    for (const target of targets) {
      const project = await this.db.manager.findOneBy(Project, {
        id: target.projectId,
        ownerId: target.ownerId,
        deletedAt: IsNull(),
      });
      if (!project) continue;
      const connection = await this.db.manager.findOneBy(GithubConnection, {
        ownerId: target.ownerId,
        connected: true,
        installationId: target.installationId,
      });
      if (!connection) continue;
      const revisions = await this.db
        .getRepository(ProjectRevision)
        .createQueryBuilder('revision')
        .where(
          `revision.projectId=:project AND revision.number>=:start
           AND (revision.number>:last OR (:includeAnnotations AND revision.id=:current))`,
          {
            project: target.projectId,
            start: target.startNumber,
            last: target.lastNumber,
            includeAnnotations: target.includeAnnotations,
            current: project.currentRevisionId,
          },
        )
        .orderBy('revision.number', 'ASC')
        .take(20)
        .getMany();
      for (const revision of revisions)
        await this.db
          .transaction(async (manager) => {
            await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
              'backup:admission',
            ]);
            const current = await manager.findOne(Project, {
              where: { id: target.projectId, ownerId: target.ownerId, deletedAt: IsNull() },
              lock: { mode: 'pessimistic_write' },
            });
            const active = await manager.findOneBy(BackupTarget, {
              projectId: target.projectId,
              version: target.version,
              enabled: true,
            });
            if (
              current &&
              active &&
              (revision.number > active.lastNumber ||
                (active.includeAnnotations && revision.id === current.currentRevisionId))
            )
              await this.backups.enqueue(manager, active, revision, current.currentRevisionId);
          })
          .catch(() => undefined);
    }
    // A failed/conflicted earliest revision blocks later ones until explicit retry or a new branch.
    for (const target of targets) {
      const rows = await this.db
        .getRepository(BackupRun)
        .createQueryBuilder('run')
        .where(
          'run.projectId=:project AND run.targetVersion=:version AND run.status NOT IN (:...done)',
          { project: target.projectId, version: target.version, done: ['succeeded', 'cancelled'] },
        )
        .orderBy('run.revisionNumber', 'ASC')
        .addOrderBy('run.id', 'ASC')
        .take(1)
        .getMany();
      const row = rows[0];
      if (row?.status === 'queued' && row.availableAt.getTime() <= Date.now()) {
        await this.process(row.id);
        break;
      }
    }
  }
  async process(id: number): Promise<void> {
    const token = randomUUID();
    const claim = await this.db.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['backup:claim']);
      const run = await manager.findOne(BackupRun, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (
        !run ||
        run.status !== 'queued' ||
        run.attempts >= 3 ||
        run.availableAt.getTime() > Date.now()
      )
        return null;
      const target = await manager.findOneBy(BackupTarget, {
        projectId: run.projectId,
        version: run.targetVersion,
        enabled: true,
      });
      if (!target) return null;
      if (
        (await manager.countBy(BackupRun, { status: 'running' })) >= 2 ||
        (await manager.countBy(BackupRun, { projectId: run.projectId, status: 'running' })) > 0
      )
        return null;
      const earlier = await manager
        .getRepository(BackupRun)
        .createQueryBuilder('run')
        .where(
          'run.projectId=:project AND run.targetVersion=:version AND (run.revisionNumber < :number OR (run.revisionNumber = :number AND run.id < :id)) AND run.status NOT IN (:...done)',
          {
            project: run.projectId,
            version: run.targetVersion,
            number: run.revisionNumber,
            id: run.id,
            done: ['succeeded', 'cancelled'],
          },
        )
        .getCount();
      if (earlier) return null;
      await manager.update(
        BackupRun,
        { id },
        {
          status: 'running',
          attempts: run.attempts + 1,
          leaseToken: token,
          leaseExpiresAt: new Date(Date.now() + 180000),
          errorCode: null,
        },
      );
      return { run, target };
    });
    if (!claim) return;
    const { run, target } = claim;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120000);
    let connectionVersion: number | undefined;
    try {
      connectionVersion = (
        await this.db.manager.findOneBy(GithubConnection, { ownerId: target.ownerId })
      )?.version;
      await this.authorize(run, target, token);
      const credentials = await this.connections.credentials(target.ownerId);
      connectionVersion = credentials.connection.version;
      const repository = await this.github.repository(
        credentials.token,
        target.installationId,
        target.repositoryId,
      );
      if (!repository.private && !target.publicAcknowledged)
        throw new GithubError('PUBLIC_REPOSITORY_ACK_REQUIRED');
      const installationToken = await this.github.installationToken(
        target.installationId,
        target.repositoryId,
      );
      const head = await this.github.head(installationToken, repository.full_name, target.branch);
      if (run.commitSha && head === run.commitSha) {
        await this.finish(run, target, token, run.commitSha);
        return;
      }
      let expected = run.commitSha ? run.parentSha : target.lastCommitSha;
      let destination: { path: string; baseTree: string } | undefined;
      if (target.directory && !run.commitSha) {
        if (!head) throw new GithubError('REMOTE_DIVERGED');
        const current = await this.github.projectTree(
          installationToken,
          repository.full_name,
          head,
          target.directory,
          controller.signal,
        );
        const previous =
          target.lastCommitSha === head
            ? current
            : target.lastCommitSha
              ? await this.github.projectTree(
                  installationToken,
                  repository.full_name,
                  target.lastCommitSha,
                  target.directory,
                  controller.signal,
                )
              : undefined;
        if (
          current.entry?.sha !== previous?.entry?.sha ||
          (current.entry && current.entry.type !== 'tree') ||
          (target.lastCommitSha && !previous?.entry)
        )
          throw new GithubError('REMOTE_DIVERGED');
        expected = head;
        destination = { path: target.directory, baseTree: current.root };
      }
      if (head !== expected) throw new GithubError('REMOTE_DIVERGED');
      let commit = run.commitSha;
      if (!commit) {
        const actor = {
          userId: target.ownerId,
          channel: 'web' as const,
          credentialId: target.createdByCredentialId,
        };
        const bundle = await this.transfer.projectBundle(
          actor,
          target.projectId,
          run.revisionId,
          target.includeContext,
        );
        this.backups.safePaths(bundle.files.map((f) => f.path));
        bundle.annotations = run.annotations ?? undefined;
        const entries = bundleEntries(
          bundle,
          target.includeContext || bundle.annotations ? 'project' : 'document',
          target.includeContext,
        );
        const known = new Set<string>();
        if (target.lastCommitSha) {
          const previous = await this.db.manager.findOne(BackupRun, {
            where: {
              projectId: target.projectId,
              targetVersion: target.version,
              status: 'succeeded',
              commitSha: target.lastCommitSha,
            },
          });
          if (previous) {
            const old = await this.transfer.projectBundle(
              actor,
              target.projectId,
              previous.revisionId,
              target.includeContext,
            );
            old.annotations = previous.annotations ?? undefined;
            for (const entry of bundleEntries(
              old,
              target.includeContext || old.annotations ? 'project' : 'document',
              target.includeContext,
            ))
              known.add(gitBlobSha(entry.bytes));
          }
        }
        const revision = await this.db.manager.findOneByOrFail(ProjectRevision, {
          id: run.revisionId,
          projectId: run.projectId,
        });
        commit = await this.github.commit(
          installationToken,
          repository.full_name,
          entries,
          head,
          `Typstoria backup revision ${revision.number}\n`,
          (run.annotations ? run.createdAt : revision.createdAt).toISOString(),
          known,
          controller.signal,
          destination,
        );
        const saved = await this.db.manager.update(
          BackupRun,
          { id: run.id, leaseToken: token, leaseExpiresAt: MoreThan(new Date()) },
          { commitSha: commit, parentSha: head, repositoryName: repository.full_name },
        );
        if (saved.affected !== 1) throw new GithubError('WORKER_LOST');
      }
      await this.authorize(run, target, token);

      await this.github.advance(
        installationToken,
        repository.node_id,
        target.branch,
        expected,
        commit,
        controller.signal,
      );
      await this.finish(run, target, token, commit);
    } catch (error) {
      const code =
        error instanceof GithubError
          ? error.code
          : error instanceof HttpException
            ? error.getStatus() === 404
              ? 'ACCESS_REVOKED'
              : 'BACKUP_CONTENT_LIMIT'
            : 'BACKUP_UNAVAILABLE';
      const retry =
        (error instanceof GithubError ? error.retryable : !(error instanceof HttpException)) &&
        run.attempts + 1 < 3;
      await this.db.manager.update(
        BackupRun,
        { id: run.id, leaseToken: token, leaseExpiresAt: MoreThan(new Date()) },
        {
          status: retry
            ? 'queued'
            : code === 'REMOTE_DIVERGED'
              ? 'conflict'
              : ['BACKUP_DISABLED', 'CONFIGURATION_CHANGED', 'ACCESS_REVOKED'].includes(code)
                ? 'cancelled'
                : 'failed',
          errorCode: code,
          availableAt: new Date(Date.now() + Math.min(60000, 5000 * 2 ** run.attempts)),
          leaseToken: null,
          leaseExpiresAt: null,
          finishedAt: retry ? null : new Date(),
        },
      );
      if (
        connectionVersion !== undefined &&
        ['GITHUB_AUTH_REVOKED', 'GITHUB_CREDENTIALS_UNAVAILABLE'].includes(code)
      )
        await this.connections.deactivate(target.ownerId, connectionVersion);
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
  }
  private async authorize(run: BackupRun, target: BackupTarget, token: string) {
    const lease = await this.db.manager.findOneBy(BackupRun, {
      id: run.id,
      status: 'running',
      leaseToken: token,
      leaseExpiresAt: MoreThan(new Date()),
    });
    if (!lease) throw new GithubError('WORKER_LOST');
    const active = await this.db.manager.findOneBy(BackupTarget, {
      projectId: target.projectId,
      version: run.targetVersion,
      enabled: true,
    });
    if (!active) throw new GithubError('CONFIGURATION_CHANGED');
    const project = await this.db.manager.findOneBy(Project, {
      id: target.projectId,
      ownerId: target.ownerId,
      deletedAt: IsNull(),
    });
    const user = await this.db.manager.findOneBy(User, { id: target.ownerId });
    const connection = await this.db.manager.findOneBy(GithubConnection, {
      ownerId: target.ownerId,
      installationId: target.installationId,
      connected: true,
    });
    if (!project || !user?.emailVerifiedAt || !connection) throw new GithubError('ACCESS_REVOKED');
  }
  private async finish(run: BackupRun, target: BackupTarget, token: string, commit: string) {
    await this.db.transaction(async (manager) => {
      const current = await manager.findOne(BackupTarget, {
        where: { projectId: target.projectId, version: run.targetVersion, enabled: true },
        lock: { mode: 'pessimistic_write' },
      });
      if (!current) throw new GithubError('CONFIGURATION_CHANGED');
      const saved = await manager.update(
        BackupRun,
        { id: run.id, leaseToken: token, leaseExpiresAt: MoreThan(new Date()) },
        {
          status: 'succeeded',
          commitSha: commit,
          errorCode: null,
          leaseToken: null,
          leaseExpiresAt: null,
          finishedAt: new Date(),
        },
      );
      if (saved.affected !== 1) throw new GithubError('WORKER_LOST');
      await manager.update(
        BackupTarget,
        { projectId: target.projectId, version: run.targetVersion },
        { lastCommitSha: commit, lastNumber: Math.max(current.lastNumber, run.revisionNumber) },
      );
    });
  }
}
