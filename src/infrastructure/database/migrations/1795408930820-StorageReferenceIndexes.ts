import type { MigrationInterface, QueryRunner } from 'typeorm';

export class StorageReferenceIndexes1795408930820 implements MigrationInterface {
  name = 'StorageReferenceIndexes1795408930820';
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(
      'CREATE INDEX "project_snapshots_project_id_idx" ON "project_snapshots" ("project_id")',
    );
    await runner.query(
      'CREATE INDEX "project_revisions_parent_idx" ON "project_revisions" ("parent_revision_id")',
    );
    await runner.query(
      'CREATE INDEX "project_revisions_snapshot_idx" ON "project_revisions" ("snapshot_id")',
    );
    await runner.query('CREATE INDEX "snapshot_files_blob_idx" ON "snapshot_files" ("blob_id")');
    await runner.query('CREATE INDEX "snapshot_files_file_idx" ON "snapshot_files" ("file_id")');
    await runner.query(
      'CREATE INDEX "file_identities_project_idx" ON "file_identities" ("project_id")',
    );
    await runner.query('CREATE INDEX "staged_uploads_blob_idx" ON "staged_uploads" ("blob_id")');
    await runner.query(
      'CREATE INDEX "compile_jobs_revision_idx" ON "compile_jobs" ("revision_id")',
    );
    await runner.query(
      'CREATE INDEX "compile_jobs_snapshot_idx" ON "compile_jobs" ("snapshot_id")',
    );
    await runner.query(
      'CREATE INDEX "compile_jobs_candidate_idx" ON "compile_jobs" ("proposal_id")',
    );
    await runner.query(
      'CREATE INDEX "proposal_candidates_snapshot_idx" ON "proposal_candidates" ("snapshot_id")',
    );
    await runner.query(
      'CREATE INDEX "proposal_candidates_base_revision_idx" ON "proposal_candidates" ("base_revision_id")',
    );
    await runner.query(
      'CREATE INDEX "proposals_accepted_revision_idx" ON "proposals" ("accepted_revision_id")',
    );
    await runner.query(
      'CREATE INDEX "proposal_validations_job_idx" ON "proposal_validations" ("compile_job_id")',
    );
    await runner.query(
      'CREATE INDEX "snapshot_materials_identity_idx" ON "snapshot_materials" ("material_id")',
    );
    await runner.query(
      'CREATE INDEX "snapshot_materials_version_idx" ON "snapshot_materials" ("version_id")',
    );
    await runner.query(
      'CREATE INDEX "material_versions_blob_idx" ON "material_versions" ("blob_id")',
    );
    await runner.query(
      'CREATE INDEX "template_versions_archive_blob_idx" ON "template_versions" ("archive_blob_id")',
    );
    await runner.query('CREATE INDEX "backup_runs_revision_idx" ON "backup_runs" ("revision_id")');
    await runner.query('CREATE INDEX "annotations_revision_idx" ON "annotations" ("revision_id")');
    await runner.query('CREATE INDEX "annotations_file_idx" ON "annotations" ("file_id")');
  }
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP INDEX "annotations_file_idx"');
    await runner.query('DROP INDEX "annotations_revision_idx"');
    await runner.query('DROP INDEX "backup_runs_revision_idx"');
    await runner.query('DROP INDEX "template_versions_archive_blob_idx"');
    await runner.query('DROP INDEX "material_versions_blob_idx"');
    await runner.query('DROP INDEX "snapshot_materials_version_idx"');
    await runner.query('DROP INDEX "snapshot_materials_identity_idx"');
    await runner.query('DROP INDEX "proposal_validations_job_idx"');
    await runner.query('DROP INDEX "proposals_accepted_revision_idx"');
    await runner.query('DROP INDEX "proposal_candidates_base_revision_idx"');
    await runner.query('DROP INDEX "proposal_candidates_snapshot_idx"');
    await runner.query('DROP INDEX "compile_jobs_candidate_idx"');
    await runner.query('DROP INDEX "compile_jobs_snapshot_idx"');
    await runner.query('DROP INDEX "compile_jobs_revision_idx"');
    await runner.query('DROP INDEX "staged_uploads_blob_idx"');
    await runner.query('DROP INDEX "file_identities_project_idx"');
    await runner.query('DROP INDEX "snapshot_files_file_idx"');
    await runner.query('DROP INDEX "snapshot_files_blob_idx"');
    await runner.query('DROP INDEX "project_revisions_snapshot_idx"');
    await runner.query('DROP INDEX "project_revisions_parent_idx"');
    await runner.query('DROP INDEX "project_snapshots_project_id_idx"');
  }
}
