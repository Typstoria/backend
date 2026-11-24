import type { MigrationInterface, QueryRunner } from 'typeorm';

export class PortableAnnotations1795470000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query('ALTER TABLE annotations ADD COLUMN source_path varchar(1024)');
    await runner.query(
      'ALTER TABLE backup_targets ADD COLUMN include_annotations boolean NOT NULL DEFAULT false',
    );
    await runner.query('ALTER TABLE backup_runs ADD COLUMN annotations jsonb');
    await runner.query('ALTER TABLE backup_runs DROP CONSTRAINT backup_runs_revision_key');
    await runner.query(
      'CREATE INDEX backup_runs_target_revision_idx ON backup_runs (project_id, target_version, revision_id, id)',
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    const [row]: { used: boolean }[] = await runner.query(
      `SELECT EXISTS (SELECT 1 FROM backup_runs WHERE annotations IS NOT NULL)
           OR EXISTS (SELECT 1 FROM backup_targets WHERE include_annotations)
           OR EXISTS (SELECT 1 FROM annotations WHERE source_path IS NOT NULL) AS used`,
    );
    if (row?.used) throw new Error('Portable annotations are in use');
    await runner.query('DROP INDEX backup_runs_target_revision_idx');
    await runner.query(
      'ALTER TABLE backup_runs ADD CONSTRAINT backup_runs_revision_key UNIQUE (project_id, target_version, revision_id)',
    );
    await runner.query('ALTER TABLE backup_runs DROP COLUMN annotations');
    await runner.query('ALTER TABLE backup_targets DROP COLUMN include_annotations');
    await runner.query('ALTER TABLE annotations DROP COLUMN source_path');
  }
}
