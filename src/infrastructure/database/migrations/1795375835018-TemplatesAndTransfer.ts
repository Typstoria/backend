import type { MigrationInterface, QueryRunner } from 'typeorm';

export class TemplatesAndTransfer1795375835018 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(
      `CREATE TABLE template_versions (id SERIAL CONSTRAINT template_versions_pkey PRIMARY KEY, owner_id integer NOT NULL, archive_blob_id integer NOT NULL, title varchar(200) NOT NULL, description varchar(2000) NOT NULL DEFAULT '', include_context boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(), CONSTRAINT template_versions_owner_fkey FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE, CONSTRAINT template_versions_archive_fkey FOREIGN KEY (archive_blob_id,owner_id) REFERENCES blobs(id,owner_id) DEFERRABLE INITIALLY DEFERRED)`,
    );
    await runner.query(
      'CREATE INDEX template_versions_owner_id_idx ON template_versions(owner_id,id)',
    );
    await runner.query(
      `CREATE TABLE template_shares (id SERIAL CONSTRAINT template_shares_pkey PRIMARY KEY, template_id integer NOT NULL, secret_hash varchar(64) NOT NULL, expires_at timestamptz NOT NULL, revoked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), CONSTRAINT template_shares_template_fkey FOREIGN KEY (template_id) REFERENCES template_versions(id) ON DELETE CASCADE)`,
    );
    await runner.query(
      'CREATE UNIQUE INDEX template_shares_secret_key ON template_shares(secret_hash)',
    );
    await runner.query(
      'CREATE INDEX template_shares_template_id_idx ON template_shares(template_id,id)',
    );
    await runner.query('ALTER TABLE audit_events ALTER COLUMN project_id DROP NOT NULL');
    await runner.query('ALTER TABLE audit_events DROP CONSTRAINT audit_events_actor_fkey');
    await runner.query(
      'ALTER TABLE audit_events ADD CONSTRAINT audit_events_actor_fkey FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED',
    );
  }
  async down(runner: QueryRunner): Promise<void> {
    const [row]: { used: boolean }[] = await runner.query(
      'SELECT EXISTS(SELECT 1 FROM template_versions) OR EXISTS(SELECT 1 FROM template_shares) OR EXISTS(SELECT 1 FROM audit_events WHERE project_id IS NULL) AS used',
    );
    if (row?.used)
      throw new Error(
        'Cannot revert while template/share records or account-level audit events exist',
      );
    await runner.query('DROP TABLE template_shares');
    await runner.query('DROP TABLE template_versions');
    await runner.query('ALTER TABLE audit_events ALTER COLUMN project_id SET NOT NULL');
    await runner.query('ALTER TABLE audit_events DROP CONSTRAINT audit_events_actor_fkey');
    await runner.query(
      'ALTER TABLE audit_events ADD CONSTRAINT audit_events_actor_fkey FOREIGN KEY (actor_id) REFERENCES users(id) DEFERRABLE INITIALLY DEFERRED',
    );
  }
}
