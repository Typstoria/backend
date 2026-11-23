import { MigrationInterface, QueryRunner } from 'typeorm';

export class EditorAndGithubBackup1795378913263 implements MigrationInterface {
  name = 'EditorAndGithubBackup1795378913263';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "github_connections" ("owner_id" integer NOT NULL, "installation_id" bigint, "github_user_id" bigint, "login" character varying(100), "access_token" text, "refresh_token" text, "expires_at" TIMESTAMP WITH TIME ZONE, "refresh_expires_at" TIMESTAMP WITH TIME ZONE, "state_hash" character varying(64), "state_session_id" integer, "state_expires_at" TIMESTAMP WITH TIME ZONE, "connected" boolean NOT NULL DEFAULT false, "version" integer NOT NULL DEFAULT '0', "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "github_connections_pkey" PRIMARY KEY ("owner_id"))`,
    );
    await queryRunner.query(
      `CREATE TABLE "backup_targets" ("project_id" integer NOT NULL, "owner_id" integer NOT NULL, "installation_id" bigint NOT NULL, "repository_id" bigint NOT NULL, "repository_node_id" character varying(200) NOT NULL, "repository_name" character varying(300) NOT NULL, "repository_private" boolean NOT NULL, "branch" character varying(200) NOT NULL, "include_context" boolean NOT NULL DEFAULT false, "public_acknowledged" boolean NOT NULL DEFAULT false, "enabled" boolean NOT NULL DEFAULT false, "version" integer NOT NULL DEFAULT '1', "start_number" integer NOT NULL, "last_number" integer NOT NULL DEFAULT '0', "last_commit_sha" character varying(40), "created_by_credential_id" integer NOT NULL, "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "backup_targets_destination_key" UNIQUE ("repository_id", "branch"), CONSTRAINT "backup_targets_pkey" PRIMARY KEY ("project_id"))`,
    );
    await queryRunner.query(
      `CREATE TABLE "backup_runs" ("id" SERIAL NOT NULL, "project_id" integer NOT NULL, "revision_id" integer NOT NULL, "revision_number" integer NOT NULL, "target_version" integer NOT NULL, "repository_name" character varying(300) NOT NULL, "branch" character varying(200) NOT NULL, "include_context" boolean NOT NULL, "status" character varying(16) NOT NULL DEFAULT 'queued', "attempts" integer NOT NULL DEFAULT '0', "parent_sha" character varying(40), "commit_sha" character varying(40), "error_code" character varying(40), "lease_token" uuid, "lease_expires_at" TIMESTAMP WITH TIME ZONE, "available_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "finished_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "backup_runs_revision_key" UNIQUE ("project_id", "target_version", "revision_id"), CONSTRAINT "backup_runs_status_check" CHECK (status IN ('queued','running','succeeded','failed','conflict','cancelled')), CONSTRAINT "backup_runs_pkey" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "backup_runs_dispatch_idx" ON "backup_runs"  ("status", "available_at") `,
    );
    await queryRunner.query(`ALTER TABLE "compile_jobs" ADD "editor_session_id" uuid`);
    await queryRunner.query(`ALTER TABLE "compile_jobs" ADD "editor_credential_id" integer`);
    await queryRunner.query(
      `ALTER TABLE "compile_jobs" ADD "editor_expires_at" TIMESTAMP WITH TIME ZONE`,
    );
    await queryRunner.query(`ALTER TABLE "compile_jobs" ADD "document_versions" jsonb`);
    await queryRunner.query('ALTER TABLE compile_jobs DROP CONSTRAINT compile_jobs_target_check');
    await queryRunner.query(
      `ALTER TABLE compile_jobs ADD CONSTRAINT compile_jobs_target_check CHECK ((((revision_id IS NOT NULL AND proposal_id IS NULL AND candidate_version IS NULL) OR (revision_id IS NULL AND proposal_id IS NOT NULL AND candidate_version IS NOT NULL)) AND editor_session_id IS NULL AND editor_credential_id IS NULL AND editor_expires_at IS NULL AND document_versions IS NULL) OR (revision_id IS NULL AND proposal_id IS NULL AND candidate_version IS NULL AND editor_session_id IS NOT NULL AND editor_credential_id IS NOT NULL AND editor_expires_at IS NOT NULL AND document_versions IS NOT NULL))`,
    );
    await queryRunner.query(
      `ALTER TABLE "github_connections" ADD CONSTRAINT "github_connections_owner_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "backup_targets" ADD CONSTRAINT "backup_targets_project_fkey" FOREIGN KEY ("project_id", "owner_id") REFERENCES "projects"("id","owner_id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "backup_runs" ADD CONSTRAINT "backup_runs_revision_fkey" FOREIGN KEY ("revision_id", "project_id") REFERENCES "project_revisions"("id","project_id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED`,
    );
    await queryRunner.query(
      `ALTER TABLE "backup_runs" ADD CONSTRAINT "backup_runs_target_fkey" FOREIGN KEY ("project_id") REFERENCES "backup_targets"("project_id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "compile_jobs" ADD CONSTRAINT "compile_jobs_editor_credential_fkey" FOREIGN KEY ("editor_credential_id") REFERENCES "web_sessions"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const [row]: { used: boolean }[] = await queryRunner.query(
      'SELECT EXISTS(SELECT 1 FROM github_connections) OR EXISTS(SELECT 1 FROM backup_targets) OR EXISTS(SELECT 1 FROM backup_runs) OR EXISTS(SELECT 1 FROM compile_jobs WHERE editor_session_id IS NOT NULL) AS used',
    );
    if (row?.used)
      throw new Error('Cannot revert while editor previews or GitHub backup records exist');
    await queryRunner.query('ALTER TABLE compile_jobs DROP CONSTRAINT compile_jobs_target_check');
    await queryRunner.query(
      'ALTER TABLE compile_jobs ADD CONSTRAINT compile_jobs_target_check CHECK ((revision_id IS NOT NULL AND proposal_id IS NULL AND candidate_version IS NULL) OR (revision_id IS NULL AND proposal_id IS NOT NULL AND candidate_version IS NOT NULL))',
    );
    await queryRunner.query(
      `ALTER TABLE "compile_jobs" DROP CONSTRAINT "compile_jobs_editor_credential_fkey"`,
    );
    await queryRunner.query(`ALTER TABLE "backup_runs" DROP CONSTRAINT "backup_runs_target_fkey"`);
    await queryRunner.query(
      `ALTER TABLE "backup_runs" DROP CONSTRAINT "backup_runs_revision_fkey"`,
    );
    await queryRunner.query(
      `ALTER TABLE "backup_targets" DROP CONSTRAINT "backup_targets_project_fkey"`,
    );
    await queryRunner.query(
      `ALTER TABLE "github_connections" DROP CONSTRAINT "github_connections_owner_fkey"`,
    );
    await queryRunner.query(`ALTER TABLE "compile_jobs" DROP COLUMN "document_versions"`);
    await queryRunner.query(`ALTER TABLE "compile_jobs" DROP COLUMN "editor_expires_at"`);
    await queryRunner.query(`ALTER TABLE "compile_jobs" DROP COLUMN "editor_credential_id"`);
    await queryRunner.query(`ALTER TABLE "compile_jobs" DROP COLUMN "editor_session_id"`);
    await queryRunner.query(`DROP INDEX "backup_runs_dispatch_idx"`);
    await queryRunner.query(`DROP TABLE "backup_runs"`);
    await queryRunner.query(`DROP TABLE "backup_targets"`);
    await queryRunner.query(`DROP TABLE "github_connections"`);
  }
}
