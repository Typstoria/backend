import { checkRevisionQuota } from '../../files/infrastructure/owner-quota';
import type { EntityManager } from 'typeorm';
import type { UserActor } from '../../../common/actor/actor';
import type { StoredBlob } from '../../files/infrastructure/blob-storage';
import { GitRevisionMapping } from '../../history/infrastructure/persistence/entities/git-revision-mapping.entity';
import { ProjectRevision } from '../../revisions/infrastructure/persistence/entities/project-revision.entity';
import { writeSnapshot } from '../../revisions/infrastructure/write-snapshot';
import type { TextSnapshot } from '../domain/text-changes';
import { Project } from './persistence/entities/project.entity';

/** Deferred composite FKs allow the complete initial graph to become visible in one transaction. */
export async function reserveProject(manager: EntityManager, ownerId: number, title: string) {
  const [row]: { id: number }[] = await manager.query(
    "SELECT nextval(pg_get_serial_sequence('project_revisions', 'id'))::integer AS id",
  );
  const project = await manager.save(
    Project,
    manager.create(Project, { ownerId, title, currentRevisionId: row!.id }),
  );
  return project;
}
export async function writeInitialRevision(
  manager: EntityManager,
  actor: UserActor,
  project: Project,
  draft: TextSnapshot,
  staged: ReadonlyMap<string, StoredBlob>,
  operation: string,
  summary: string,
) {
  const { snapshot } = await writeSnapshot(manager, actor.userId, project.id, draft, staged);
  await checkRevisionQuota(manager, actor.userId);
  await manager
    .createQueryBuilder()
    .insert()
    .into(ProjectRevision, [
      'id',
      'projectId',
      'number',
      'parentRevisionId',
      'snapshotId',
      'actorId',
      'channel',
      'operation',
      'summary',
    ])
    .values({
      id: project.currentRevisionId,
      projectId: project.id,
      number: 1,
      parentRevisionId: null,
      snapshotId: snapshot.id,
      actorId: actor.userId,
      channel: actor.channel,
      operation,
      summary,
    })
    .execute();
  await manager.insert(GitRevisionMapping, {
    revisionId: project.currentRevisionId,
    projectId: project.id,
  });
  return {
    projectId: project.id,
    revisionId: project.currentRevisionId,
    revisionNumber: 1,
    mainFileId: snapshot.mainFileId,
    manifestHash: snapshot.manifestHash,
    historySyncStatus: 'pending' as const,
  };
}
