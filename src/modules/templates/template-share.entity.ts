import {
  Column,
  CreateDateColumn,
  Entity,
  ForeignKey,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';
@Entity('template_shares')
@Index('template_shares_template_id_idx', ['templateId', 'id'])
@Index('template_shares_secret_key', ['secretHash'], { unique: true })
@ForeignKey('TemplateVersion', ['templateId'], ['id'], {
  name: 'template_shares_template_fkey',
  onDelete: 'CASCADE',
})
export class TemplateShare {
  @PrimaryGeneratedColumn('increment', {
    type: 'integer',
    primaryKeyConstraintName: 'template_shares_pkey',
  })
  id!: number;
  @Column({ name: 'template_id', type: 'integer' }) templateId!: number;
  @Column({ name: 'secret_hash', type: 'varchar', length: 64, select: false }) secretHash!: string;
  @Column({ name: 'expires_at', type: 'timestamptz' }) expiresAt!: Date;
  @Column({ name: 'revoked_at', type: 'timestamptz', nullable: true }) revokedAt!: Date | null;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt!: Date;
}
