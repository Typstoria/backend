import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  ForeignKey,
  Index,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';
import type { BundleAnnotation } from '../transfer/bundle-annotations';

@Entity('github_connections')
@ForeignKey('User', ['ownerId'], ['id'], {
  name: 'github_connections_owner_fkey',
  onDelete: 'CASCADE',
})
export class GithubConnection {
  @PrimaryColumn({
    name: 'owner_id',
    type: 'integer',
    primaryKeyConstraintName: 'github_connections_pkey',
  })
  ownerId!: number;
  @Column({ name: 'installation_id', type: 'bigint', nullable: true }) installationId!:
    string | null;
  @Column({ name: 'github_user_id', type: 'bigint', nullable: true }) githubUserId!: string | null;
  @Column({ type: 'varchar', length: 100, nullable: true }) login!: string | null;
  @Column({ name: 'access_token', type: 'text', nullable: true, select: false }) accessToken!:
    string | null;
  @Column({ name: 'refresh_token', type: 'text', nullable: true, select: false }) refreshToken!:
    string | null;
  @Column({ name: 'expires_at', type: 'timestamptz', nullable: true }) expiresAt!: Date | null;
  @Column({ name: 'refresh_expires_at', type: 'timestamptz', nullable: true })
  refreshExpiresAt!: Date | null;
  @Column({ name: 'state_hash', type: 'varchar', length: 64, nullable: true, select: false })
  stateHash!: string | null;
  @Column({ name: 'state_session_id', type: 'integer', nullable: true }) stateSessionId!:
    number | null;
  @Column({ name: 'state_expires_at', type: 'timestamptz', nullable: true })
  stateExpiresAt!: Date | null;
  @Column({ type: 'boolean', default: false }) connected!: boolean;
  @Column({ type: 'integer', default: 0 }) version!: number;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' }) updatedAt!: Date;
}
@Entity('backup_targets')
@Unique('backup_targets_destination_key', ['repositoryId', 'branch'])
@ForeignKey('Project', ['projectId', 'ownerId'], ['id', 'ownerId'], {
  name: 'backup_targets_project_fkey',
  onDelete: 'CASCADE',
})
export class BackupTarget {
  @PrimaryColumn({
    name: 'project_id',
    type: 'integer',
    primaryKeyConstraintName: 'backup_targets_pkey',
  })
  projectId!: number;
  @Column({ name: 'owner_id', type: 'integer' }) ownerId!: number;
  @Column({ name: 'installation_id', type: 'bigint' }) installationId!: string;
  @Column({ name: 'repository_id', type: 'bigint' }) repositoryId!: string;
  @Column({ name: 'repository_node_id', type: 'varchar', length: 200 }) repositoryNodeId!: string;
  @Column({ name: 'repository_name', type: 'varchar', length: 300 }) repositoryName!: string;
  @Column({ name: 'repository_private', type: 'boolean' }) repositoryPrivate!: boolean;
  @Column({ type: 'varchar', length: 200 }) branch!: string;
  @Column({ type: 'varchar', length: 100, nullable: true }) directory!: string | null;
  @Column({ name: 'include_context', type: 'boolean', default: false }) includeContext!: boolean;
  @Column({ name: 'include_annotations', type: 'boolean', default: false })
  includeAnnotations!: boolean;
  @Column({ name: 'public_acknowledged', type: 'boolean', default: false })
  publicAcknowledged!: boolean;
  @Column({ type: 'boolean', default: false }) enabled!: boolean;
  @Column({ type: 'integer', default: 1 }) version!: number;
  @Column({ name: 'start_number', type: 'integer' }) startNumber!: number;
  @Column({ name: 'last_number', type: 'integer', default: 0 }) lastNumber!: number;
  @Column({ name: 'last_commit_sha', type: 'varchar', length: 40, nullable: true }) lastCommitSha!:
    string | null;
  @Column({ name: 'created_by_credential_id', type: 'integer' }) createdByCredentialId!: number;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' }) updatedAt!: Date;
}
export type BackupStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'conflict' | 'cancelled';
@Entity('backup_runs')
@Index('backup_runs_revision_idx', ['revisionId'])
@Index('backup_runs_target_revision_idx', ['projectId', 'targetVersion', 'revisionId', 'id'])
@Index('backup_runs_dispatch_idx', ['status', 'availableAt'])
@Check(
  'backup_runs_status_check',
  `status IN ('queued','running','succeeded','failed','conflict','cancelled')`,
)
@ForeignKey('BackupTarget', ['projectId'], ['projectId'], {
  name: 'backup_runs_target_fkey',
  onDelete: 'CASCADE',
})
@ForeignKey('ProjectRevision', ['revisionId', 'projectId'], ['id', 'projectId'], {
  name: 'backup_runs_revision_fkey',
  deferrable: 'INITIALLY DEFERRED',
})
export class BackupRun {
  @PrimaryGeneratedColumn('increment', {
    type: 'integer',
    primaryKeyConstraintName: 'backup_runs_pkey',
  })
  id!: number;
  @Column({ name: 'project_id', type: 'integer' }) projectId!: number;
  @Column({ name: 'revision_id', type: 'integer' }) revisionId!: number;
  @Column({ name: 'revision_number', type: 'integer' }) revisionNumber!: number;
  @Column({ name: 'target_version', type: 'integer' }) targetVersion!: number;
  @Column({ name: 'repository_name', type: 'varchar', length: 300 }) repositoryName!: string;
  @Column({ type: 'varchar', length: 200 }) branch!: string;
  @Column({ name: 'include_context', type: 'boolean' }) includeContext!: boolean;
  @Column({ type: 'jsonb', nullable: true }) annotations!: BundleAnnotation[] | null;
  @Column({ type: 'varchar', length: 16, default: 'queued' }) status!: BackupStatus;
  @Column({ type: 'integer', default: 0 }) attempts!: number;
  @Column({ name: 'parent_sha', type: 'varchar', length: 40, nullable: true }) parentSha!:
    string | null;
  @Column({ name: 'commit_sha', type: 'varchar', length: 40, nullable: true }) commitSha!:
    string | null;
  @Column({ name: 'error_code', type: 'varchar', length: 40, nullable: true }) errorCode!:
    string | null;
  @Column({ name: 'lease_token', type: 'uuid', nullable: true, select: false }) leaseToken!:
    string | null;
  @Column({ name: 'lease_expires_at', type: 'timestamptz', nullable: true })
  leaseExpiresAt!: Date | null;
  @Column({ name: 'available_at', type: 'timestamptz', default: () => 'now()' }) availableAt!: Date;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt!: Date;
  @Column({ name: 'finished_at', type: 'timestamptz', nullable: true }) finishedAt!: Date | null;
}
