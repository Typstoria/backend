import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  ForeignKey,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';
import type { TextAnchor } from './annotation-policy';

@Entity('annotations')
@Index('annotations_file_idx', ['fileId'])
@Index('annotations_revision_idx', ['revisionId'])
@Index('annotations_project_id_idx', ['projectId', 'id'])
@Check('annotations_status_check', `"status" IN ('active','resolved')`)
@Check('annotations_version_check', '"version" >= 1')
@ForeignKey('Project', ['projectId'], ['id'], {
  name: 'annotations_project_fkey',
  onDelete: 'CASCADE',
})
@ForeignKey('ProjectRevision', ['revisionId', 'projectId'], ['id', 'projectId'], {
  name: 'annotations_revision_fkey',
  deferrable: 'INITIALLY DEFERRED',
})
@ForeignKey('FileIdentity', ['fileId', 'projectId'], ['id', 'projectId'], {
  name: 'annotations_file_fkey',
  deferrable: 'INITIALLY DEFERRED',
})
export class Annotation {
  @PrimaryGeneratedColumn('increment', {
    type: 'integer',
    primaryKeyConstraintName: 'annotations_pkey',
  })
  id!: number;
  @Column({ name: 'project_id', type: 'integer' }) projectId!: number;
  @Column({ name: 'file_id', type: 'integer' }) fileId!: number;
  @Column({ name: 'revision_id', type: 'integer' }) revisionId!: number;
  @Column({ name: 'source_path', type: 'varchar', length: 1024, nullable: true })
  sourcePath!: string | null;
  @Column({ name: 'source_sha256', type: 'varchar', length: 64 }) sourceSha256!: string;
  @Column({ type: 'jsonb' }) anchor!: TextAnchor;
  @Column({ type: 'text' }) body!: string;
  @Column({ type: 'varchar', length: 16, default: 'active' }) status!: 'active' | 'resolved';
  @Column({ type: 'integer', default: 1 }) version!: number;
  @Column({ name: 'creator_id', type: 'integer' }) creatorId!: number;
  @Column({ type: 'varchar', length: 16 }) channel!: 'web' | 'mcp';
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt!: Date;
}
