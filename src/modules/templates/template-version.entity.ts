import {
  Column,
  CreateDateColumn,
  Entity,
  ForeignKey,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';
@Entity('template_versions')
@Index('template_versions_archive_blob_idx', ['archiveBlobId'])
@Index('template_versions_owner_id_idx', ['ownerId', 'id'])
@ForeignKey('User', ['ownerId'], ['id'], {
  name: 'template_versions_owner_fkey',
  onDelete: 'CASCADE',
})
@ForeignKey('Blob', ['archiveBlobId', 'ownerId'], ['id', 'ownerId'], {
  name: 'template_versions_archive_fkey',
  deferrable: 'INITIALLY DEFERRED',
})
export class TemplateVersion {
  @PrimaryGeneratedColumn('increment', {
    type: 'integer',
    primaryKeyConstraintName: 'template_versions_pkey',
  })
  id!: number;
  @Column({ name: 'owner_id', type: 'integer' }) ownerId!: number;
  @Column({ name: 'archive_blob_id', type: 'integer' }) archiveBlobId!: number;
  @Column({ type: 'varchar', length: 200 }) title!: string;
  @Column({ type: 'varchar', length: 2000, default: '' }) description!: string;
  @Column({ name: 'include_context', type: 'boolean', default: false }) includeContext!: boolean;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt!: Date;
}
