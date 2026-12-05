import type { EntityManager } from 'typeorm';
import { projectSlugBase, projectSlugMaxLength } from '../domain/project-slug';

export async function reserveProjectSlug(
  manager: EntityManager,
  ownerId: number,
  projectId: number,
  title: string,
): Promise<string> {
  const base = projectSlugBase(title);
  for (let attempt = 1; ; attempt++) {
    const suffix = attempt === 1 ? '' : `-${attempt}`;
    const slug = base.slice(0, projectSlugMaxLength - suffix.length).replace(/-+$/, '') + suffix;
    const inserted: { slug: string }[] = await manager.query(
      `INSERT INTO project_slug_aliases (owner_id, slug, project_id)
       VALUES ($1, $2, $3) ON CONFLICT (owner_id, slug) DO NOTHING RETURNING slug`,
      [ownerId, slug, projectId],
    );
    if (inserted.length) return slug;

    const [alias]: { project_id: number }[] = await manager.query(
      'SELECT project_id FROM project_slug_aliases WHERE owner_id = $1 AND slug = $2',
      [ownerId, slug],
    );
    if (alias?.project_id === projectId) return slug;
  }
}
