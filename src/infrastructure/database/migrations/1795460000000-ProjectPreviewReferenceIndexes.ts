import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Keep cover reachability and deferred revision deletion checks indexed. */
export class ProjectPreviewReferenceIndexes1795460000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query('CREATE INDEX projects_preview_blob_idx ON projects (preview_blob_id)');
    await runner.query(
      'CREATE INDEX projects_preview_revision_idx ON projects (preview_revision_id)',
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP INDEX projects_preview_revision_idx');
    await runner.query('DROP INDEX projects_preview_blob_idx');
  }
}
