import { HttpException } from '@nestjs/common';
import { In, type EntityManager } from 'typeorm';
import type { StoredBlob } from './blob-storage';
import { Blob } from './persistence/entities/blob.entity';

export const OWNER_LIMITS = {
  bytes: 1024 * 1024 * 1024,
  blobs: 100000,
  snapshots: 10000,
  revisions: 10000,
  compilations: 20000,
} as const;
export class OwnerQuotaError extends HttpException {
  constructor(kind: 'storage' | 'snapshots') {
    super(
      {
        code: kind === 'storage' ? 'OWNER_STORAGE_QUOTA' : 'OWNER_HISTORY_QUOTA',
        message:
          kind === 'storage'
            ? 'Owner storage quota exceeded; remove unused data and run maintenance'
            : 'Owner history limit reached; accepted history is retained',
      },
      429,
    );
  }
}
type Incoming = Pick<StoredBlob, 'sha256' | 'sizeBytes'>;

/** Advisory checks before staging; the same check is repeated under an owner lock at publication. */
export async function checkOwnerQuota(
  manager: EntityManager,
  ownerId: number,
  incoming: readonly Incoming[],
  contextBytes = 0,
  snapshots = 0,
) {
  const unique = new Map(incoming.map((blob) => [blob.sha256, blob]));
  const existing = unique.size
    ? await manager.findBy(Blob, { ownerId, sha256: In([...unique.keys()]) })
    : [];
  for (const blob of existing) unique.delete(blob.sha256);
  const usage = await ownerUsage(manager, ownerId);
  if (
    Number(usage.bytes) + contextBytes + [...unique.values()].reduce((n, b) => n + b.sizeBytes, 0) >
      OWNER_LIMITS.bytes ||
    Number(usage.blobs) + unique.size > OWNER_LIMITS.blobs
  )
    throw new OwnerQuotaError('storage');
  if (Number(usage.snapshots) + snapshots > OWNER_LIMITS.snapshots)
    throw new OwnerQuotaError('snapshots');
}

export async function ownerUsage(manager: EntityManager, ownerId: number) {
  const [usage]: {
    bytes: string;
    blobs: string;
    snapshots: string;
    revisions: string;
    compilations: string;
  }[] = await manager.query(
    `
    SELECT (SELECT COALESCE(sum(size_bytes),0) FROM blobs WHERE owner_id=$1)+
      (SELECT COALESCE(sum(octet_length(s.context_text)),0) FROM project_snapshots s JOIN projects p ON p.id=s.project_id WHERE p.owner_id=$1) AS bytes,
      (SELECT count(*) FROM blobs WHERE owner_id=$1) AS blobs,
      (SELECT count(*) FROM project_snapshots s JOIN projects p ON p.id=s.project_id WHERE p.owner_id=$1) AS snapshots,
      (SELECT count(*) FROM project_revisions r JOIN projects p ON p.id=r.project_id WHERE p.owner_id=$1) AS revisions,
      (SELECT count(*) FROM compile_jobs WHERE owner_id=$1) AS compilations`,
    [ownerId],
  );
  return {
    bytes: Number(usage!.bytes),
    blobs: Number(usage!.blobs),
    snapshots: Number(usage!.snapshots),
    revisions: Number(usage!.revisions),
    compilations: Number(usage!.compilations),
  };
}
export async function checkRevisionQuota(manager: EntityManager, ownerId: number) {
  if (!manager.queryRunner?.isTransactionActive)
    throw new Error('Revision publication requires a transaction');
  await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    `owner-storage:${ownerId}`,
  ]);
  if ((await ownerUsage(manager, ownerId)).revisions >= OWNER_LIMITS.revisions)
    throw new OwnerQuotaError('snapshots');
}

/** All persisted blob writers share this transaction lock; immutable bytes may be staged beforehand. */
export async function publishBlobs(
  manager: EntityManager,
  ownerId: number,
  blobs: readonly (StoredBlob & { mediaType: string })[],
  contextBytes = 0,
  snapshots = 0,
) {
  if (!manager.queryRunner?.isTransactionActive)
    throw new Error('Blob publication requires a transaction');
  await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    `owner-storage:${ownerId}`,
  ]);
  await checkOwnerQuota(manager, ownerId, blobs, contextBytes, snapshots);
  if (blobs.length)
    await manager
      .createQueryBuilder()
      .insert()
      .into(Blob)
      .values(
        [...blobs]
          .sort((a, b) => a.sha256.localeCompare(b.sha256))
          .map((blob) => ({ ...blob, ownerId })),
      )
      .orIgnore()
      .execute();
}
