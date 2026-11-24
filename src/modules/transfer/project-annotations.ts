import type { EntityManager } from 'typeorm';
import { Annotation } from '../annotations/annotation.entity';
import type { TextAnchor } from '../annotations/annotation-policy';
import { FileIdentity } from '../files/infrastructure/persistence/entities/file-identity.entity';
import { readSnapshotFiles } from '../projects/infrastructure/persistence/read-snapshot-files';
import type { BundleAnnotation } from './bundle-annotations';

export async function projectAnnotations(
  manager: EntityManager,
  projectId: number,
  snapshotId: number,
): Promise<BundleAnnotation[]> {
  const rows: {
    path: string;
    sourceSha256: string;
    orphaned: boolean;
    anchor: TextAnchor;
    body: string;
    status: Annotation['status'];
    createdAt: Date;
  }[] = await manager.query(
    `SELECT COALESCE(target.normalized_path, source.normalized_path, note.source_path) AS path,
            note.source_sha256 AS "sourceSha256", target.file_id IS NULL AS orphaned,
            note.anchor, note.body, note.status, note.created_at AS "createdAt"
     FROM annotations note
     JOIN project_revisions revision ON revision.id = note.revision_id
     LEFT JOIN snapshot_files source
       ON source.snapshot_id = revision.snapshot_id AND source.file_id = note.file_id
     LEFT JOIN snapshot_files target
       ON target.snapshot_id = $2 AND target.file_id = note.file_id AND target.content_kind = 'text'
     WHERE note.project_id = $1 ORDER BY note.id`,
    [projectId, snapshotId],
  );
  return rows.map(({ anchor: { start, end, quote, prefix, suffix }, createdAt, ...note }) => ({
    ...note,
    anchor: { start, end, quote, prefix: prefix ?? '', suffix: suffix ?? '' },
    createdAt: createdAt.toISOString(),
  }));
}

export async function restoreAnnotations(
  manager: EntityManager,
  annotations: BundleAnnotation[],
  projectId: number,
  revisionId: number,
  snapshotId: number,
  ownerId: number,
): Promise<void> {
  const files = await readSnapshotFiles(manager, projectId, snapshotId, ownerId);
  const fileIds = new Map(files.map((file) => [file.path, file.fileId]));
  const orphanPaths = [
    ...new Set(annotations.filter((note) => note.orphaned).map((note) => note.path)),
  ];
  const orphanFiles = orphanPaths.length
    ? await manager.insert(
        FileIdentity,
        orphanPaths.map(() => ({ projectId })),
      )
    : undefined;
  const orphanIds = new Map(
    orphanPaths.map((path, index) => [path, orphanFiles!.identifiers[index]!.id as number]),
  );
  await manager.insert(
    Annotation,
    annotations.map((note) => {
      const fileId = (note.orphaned ? orphanIds : fileIds).get(note.path)!;
      return {
        projectId,
        revisionId,
        fileId,
        sourcePath: note.orphaned ? note.path : null,
        sourceSha256: note.sourceSha256,
        anchor: { ...note.anchor, fileId },
        body: note.body,
        status: note.status,
        creatorId: ownerId,
        channel: 'web' as const,
        createdAt: new Date(note.createdAt),
      };
    }),
  );
}
