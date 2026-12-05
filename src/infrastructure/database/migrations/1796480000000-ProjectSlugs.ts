import type { MigrationInterface, QueryRunner } from 'typeorm';
import { reserveProjectSlug } from '../../../modules/projects/infrastructure/project-slug-allocation';

export class ProjectSlugs1796480000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE projects ADD COLUMN slug varchar(80)');
    await queryRunner.query(`
      CREATE TABLE project_slug_aliases (
        owner_id integer NOT NULL,
        slug varchar(80) NOT NULL,
        project_id integer NOT NULL,
        CONSTRAINT project_slug_aliases_pkey PRIMARY KEY (owner_id, slug),
        CONSTRAINT project_slug_aliases_owner_fkey FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
        CONSTRAINT project_slug_aliases_slug_check CHECK ("slug" ~ '^(?![0-9]+$)[a-z0-9]+(?:-[a-z0-9]+)*$')
      )
    `);
    let cursor = 0;
    for (;;) {
      const projects: { id: number; owner_id: number; title: string }[] = await queryRunner.query(
        'SELECT id, owner_id, title FROM projects WHERE id > $1 ORDER BY id LIMIT 250',
        [cursor],
      );
      if (!projects.length) break;
      for (const project of projects) {
        const slug = await reserveProjectSlug(
          queryRunner.manager,
          project.owner_id,
          project.id,
          project.title,
        );
        await queryRunner.query('UPDATE projects SET slug = $1 WHERE id = $2', [slug, project.id]);
      }
      cursor = projects.at(-1)!.id;
    }
    await queryRunner.query('ALTER TABLE projects ALTER COLUMN slug SET NOT NULL');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE project_slug_aliases');
    await queryRunner.query('ALTER TABLE projects DROP COLUMN slug');
  }
}
