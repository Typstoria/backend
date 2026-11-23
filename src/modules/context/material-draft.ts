import {
  NotFoundException,
  PayloadTooLargeException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { In, type EntityManager } from 'typeorm';
import type { TextChange } from '../projects/domain/text-changes';
import { MaterialVersion } from './material-version.entity';
import { SnapshotMaterial } from './snapshot-material.entity';

export interface DraftMaterial {
  materialId: number;
  versionId: number;
  name: string;
  sha256: string;
  sizeBytes: number;
  mediaType: string;
}
export type MaterialChange =
  | { type: 'attachMaterial'; versionId: number; name?: string }
  | { type: 'replaceMaterial'; materialId: number; versionId: number; name?: string }
  | { type: 'removeMaterial'; materialId: number };

export async function readMaterials(
  manager: EntityManager,
  projectId: number,
  snapshotId: number,
): Promise<DraftMaterial[]> {
  return manager
    .createQueryBuilder(SnapshotMaterial, 'link')
    .innerJoin(
      MaterialVersion,
      'version',
      'version.id=link.versionId AND version.projectId=link.projectId',
    )
    .select('link.materialId', 'materialId')
    .addSelect('link.versionId', 'versionId')
    .addSelect('link.name', 'name')
    .addSelect('version.sha256', 'sha256')
    .addSelect('version.sizeBytes', 'sizeBytes')
    .addSelect('version.mediaType', 'mediaType')
    .where('link.projectId=:projectId AND link.snapshotId=:snapshotId', { projectId, snapshotId })
    .orderBy('link.materialId', 'ASC')
    .getRawMany<DraftMaterial>();
}

export async function changeMaterials(
  manager: EntityManager,
  projectId: number,
  ownerId: number,
  snapshotId: number,
  operations: readonly TextChange[],
): Promise<DraftMaterial[]> {
  const materials = new Map(
    (await readMaterials(manager, projectId, snapshotId)).map((m) => [m.materialId, m]),
  );
  const ids = [...new Set(operations.flatMap((op) => ('versionId' in op ? [op.versionId] : [])))];
  const versions = ids.length
    ? await manager.findBy(MaterialVersion, { id: In(ids), projectId, ownerId })
    : [];
  if (versions.length !== ids.length) throw new NotFoundException('Material version not found');
  const versionsById = new Map(versions.map((v) => [v.id, v]));
  for (const op of operations) {
    if (op.type === 'removeMaterial') {
      if (!materials.delete(op.materialId))
        throw new UnprocessableEntityException({
          code: 'MATERIAL_NOT_IN_REVISION',
          message: 'Material not in this snapshot',
        });
    } else if (op.type === 'attachMaterial' || op.type === 'replaceMaterial') {
      const v = versionsById.get(op.versionId)!;
      const materialId = op.type === 'attachMaterial' ? v.id : op.materialId;
      if (op.type === 'attachMaterial' ? materials.has(materialId) : !materials.has(materialId))
        throw new UnprocessableEntityException({
          code: 'MATERIAL_CONFLICT',
          message: 'Material already attached or replacement target missing',
        });
      materials.set(materialId, {
        materialId,
        versionId: v.id,
        name: op.name ?? materials.get(materialId)?.name ?? v.filename,
        sha256: v.sha256,
        sizeBytes: v.sizeBytes,
        mediaType: v.mediaType,
      });
    }
  }
  if (
    materials.size > 50 ||
    [...materials.values()].reduce((sum, m) => sum + m.sizeBytes, 0) > 128 * 1024 * 1024
  )
    throw new PayloadTooLargeException('At most 50 context materials / 128 MiB per snapshot');
  return [...materials.values()].sort((a, b) => a.materialId - b.materialId);
}
