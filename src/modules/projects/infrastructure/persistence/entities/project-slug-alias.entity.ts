import { Check, Column, Entity, ForeignKey, PrimaryColumn } from 'typeorm';
import { projectSlugMaxLength, projectSlugPattern } from '../../../domain/project-slug';

@Entity({ name: 'project_slug_aliases' })
@ForeignKey('User', ['ownerId'], ['id'], {
  name: 'project_slug_aliases_owner_fkey',
  onDelete: 'CASCADE',
})
@Check('project_slug_aliases_slug_check', `"slug" ~ '${projectSlugPattern.source}'`)
export class ProjectSlugAlias {
  @PrimaryColumn({
    type: 'integer',
    name: 'owner_id',
    primaryKeyConstraintName: 'project_slug_aliases_pkey',
  })
  ownerId!: number;

  @PrimaryColumn({
    type: 'varchar',
    length: projectSlugMaxLength,
    primaryKeyConstraintName: 'project_slug_aliases_pkey',
  })
  slug!: string;

  // Preserve the reservation even when maintenance permanently removes the project.
  @Column({ type: 'integer', name: 'project_id' })
  projectId!: number;
}
