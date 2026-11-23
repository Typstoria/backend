import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  ForeignKey,
  Index,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';

export interface MaterialChunk {
  index: number;
  text: string;
  page?: number;
  sheet?: string;
  row?: number;
  line?: number;
}
@Entity('material_versions')
@Index('material_versions_blob_idx', ['blobId'])
@Unique('material_versions_id_project_key', ['id', 'projectId'])
@Index('material_versions_dispatch_idx', ['status', 'availableAt'])
@Index('material_versions_owner_created_idx', ['ownerId', 'createdAt'])
@Check('material_versions_status_check', `"status" IN ('pending','running','ready','failed')`)
@ForeignKey('Project', ['projectId', 'ownerId'], ['id', 'ownerId'], {
  name: 'material_versions_project_fkey',
  onDelete: 'CASCADE',
})
@ForeignKey('Blob', ['blobId', 'ownerId'], ['id', 'ownerId'], {
  name: 'material_versions_blob_fkey',
  deferrable: 'INITIALLY DEFERRED',
})
export class MaterialVersion {
  @PrimaryGeneratedColumn('increment', {
    type: 'integer',
    primaryKeyConstraintName: 'material_versions_pkey',
  })
  id!: number;
  @Column({ name: 'project_id', type: 'integer' }) projectId!: number;
  @Column({ name: 'owner_id', type: 'integer' }) ownerId!: number;
  @Column({ name: 'blob_id', type: 'integer' }) blobId!: number;
  @Column({ type: 'varchar', length: 255 }) filename!: string;
  @Column({ name: 'media_type', type: 'varchar', length: 100 }) mediaType!: string;
  @Column({ name: 'sha256', type: 'varchar', length: 64 }) sha256!: string;
  @Column({ name: 'size_bytes', type: 'integer' }) sizeBytes!: number;
  @Column({ type: 'varchar', length: 16, default: 'pending' }) status!:
    'pending' | 'running' | 'ready' | 'failed';
  @Column({ name: 'error_code', type: 'varchar', length: 40, nullable: true }) errorCode!:
    string | null;
  @Column({ name: 'parser_fingerprint', type: 'varchar', length: 100, nullable: true })
  parserFingerprint!: string | null;
  @Column({ type: 'jsonb', default: [], select: false }) chunks!: MaterialChunk[];
  @Column({ name: 'lease_token', type: 'uuid', nullable: true, select: false }) leaseToken!:
    string | null;
  @Column({ name: 'lease_expires_at', type: 'timestamptz', nullable: true })
  leaseExpiresAt!: Date | null;
  @Column({ type: 'integer', default: 0 }) attempts!: number;
  @Column({ name: 'available_at', type: 'timestamptz', default: () => 'now()' }) availableAt!: Date;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt!: Date;
}
