import { Index, Column, Entity, ForeignKey, PrimaryColumn } from 'typeorm';

@Entity('snapshot_materials')
@Index('snapshot_materials_version_idx', ['versionId'])
@Index('snapshot_materials_identity_idx', ['materialId'])
@ForeignKey('ProjectSnapshot', ['snapshotId', 'projectId'], ['id', 'projectId'], {
  name: 'snapshot_materials_snapshot_fkey',
  onDelete: 'CASCADE',
  deferrable: 'INITIALLY DEFERRED',
})
@ForeignKey('MaterialVersion', ['materialId', 'projectId'], ['id', 'projectId'], {
  name: 'snapshot_materials_identity_fkey',
  deferrable: 'INITIALLY DEFERRED',
})
@ForeignKey('MaterialVersion', ['versionId', 'projectId'], ['id', 'projectId'], {
  name: 'snapshot_materials_version_fkey',
  deferrable: 'INITIALLY DEFERRED',
})
export class SnapshotMaterial {
  @PrimaryColumn({
    name: 'snapshot_id',
    type: 'integer',
    primaryKeyConstraintName: 'snapshot_materials_pkey',
  })
  snapshotId!: number;
  @PrimaryColumn({
    name: 'material_id',
    type: 'integer',
    primaryKeyConstraintName: 'snapshot_materials_pkey',
  })
  materialId!: number;
  @Column({ name: 'project_id', type: 'integer' }) projectId!: number;
  @Column({ name: 'version_id', type: 'integer' }) versionId!: number;
  @Column({ type: 'varchar', length: 255 }) name!: string;
}
