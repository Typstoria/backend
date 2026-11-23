import { MigrationInterface, QueryRunner } from 'typeorm';

export class ContextAndAnnotations1795374356483 implements MigrationInterface {
  name = 'ContextAndAnnotations1795374356483';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "material_versions" ("id" SERIAL NOT NULL, "project_id" integer NOT NULL, "owner_id" integer NOT NULL, "blob_id" integer NOT NULL, "filename" character varying(255) NOT NULL, "media_type" character varying(100) NOT NULL, "sha256" character varying(64) NOT NULL, "size_bytes" integer NOT NULL, "status" character varying(16) NOT NULL DEFAULT 'pending', "error_code" character varying(40), "parser_fingerprint" character varying(100), "chunks" jsonb NOT NULL DEFAULT '[]', "lease_token" uuid, "lease_expires_at" TIMESTAMP WITH TIME ZONE, "attempts" integer NOT NULL DEFAULT '0', "available_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "material_versions_id_project_key" UNIQUE ("id", "project_id"), CONSTRAINT "material_versions_status_check" CHECK ("status" IN ('pending','running','ready','failed')), CONSTRAINT "material_versions_pkey" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "material_versions_owner_created_idx" ON "material_versions"  ("owner_id", "created_at") `,
    );
    await queryRunner.query(
      `CREATE INDEX "material_versions_dispatch_idx" ON "material_versions"  ("status", "available_at") `,
    );
    await queryRunner.query(
      `CREATE TABLE "snapshot_materials" ("snapshot_id" integer NOT NULL, "material_id" integer NOT NULL, "project_id" integer NOT NULL, "version_id" integer NOT NULL, "name" character varying(255) NOT NULL, CONSTRAINT "snapshot_materials_pkey" PRIMARY KEY ("snapshot_id", "material_id"))`,
    );
    await queryRunner.query(
      `CREATE TABLE "annotations" ("id" SERIAL NOT NULL, "project_id" integer NOT NULL, "file_id" integer NOT NULL, "revision_id" integer NOT NULL, "source_sha256" character varying(64) NOT NULL, "anchor" jsonb NOT NULL, "body" text NOT NULL, "status" character varying(16) NOT NULL DEFAULT 'active', "version" integer NOT NULL DEFAULT '1', "creator_id" integer NOT NULL, "channel" character varying(16) NOT NULL, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "annotations_version_check" CHECK ("version" >= 1), CONSTRAINT "annotations_status_check" CHECK ("status" IN ('active','resolved')), CONSTRAINT "annotations_pkey" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "annotations_project_id_idx" ON "annotations"  ("project_id", "id") `,
    );
    await queryRunner.query(
      `ALTER TABLE "material_versions" ADD CONSTRAINT "material_versions_blob_fkey" FOREIGN KEY ("blob_id", "owner_id") REFERENCES "blobs"("id","owner_id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED`,
    );
    await queryRunner.query(
      `ALTER TABLE "material_versions" ADD CONSTRAINT "material_versions_project_fkey" FOREIGN KEY ("project_id", "owner_id") REFERENCES "projects"("id","owner_id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "snapshot_materials" ADD CONSTRAINT "snapshot_materials_version_fkey" FOREIGN KEY ("version_id", "project_id") REFERENCES "material_versions"("id","project_id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED`,
    );
    await queryRunner.query(
      `ALTER TABLE "snapshot_materials" ADD CONSTRAINT "snapshot_materials_identity_fkey" FOREIGN KEY ("material_id", "project_id") REFERENCES "material_versions"("id","project_id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED`,
    );
    await queryRunner.query(
      `ALTER TABLE "snapshot_materials" ADD CONSTRAINT "snapshot_materials_snapshot_fkey" FOREIGN KEY ("snapshot_id", "project_id") REFERENCES "project_snapshots"("id","project_id") ON DELETE CASCADE ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED`,
    );
    await queryRunner.query(
      `ALTER TABLE "annotations" ADD CONSTRAINT "annotations_file_fkey" FOREIGN KEY ("file_id", "project_id") REFERENCES "file_identities"("id","project_id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED`,
    );
    await queryRunner.query(
      `ALTER TABLE "annotations" ADD CONSTRAINT "annotations_revision_fkey" FOREIGN KEY ("revision_id", "project_id") REFERENCES "project_revisions"("id","project_id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED`,
    );
    await queryRunner.query(
      `ALTER TABLE "annotations" ADD CONSTRAINT "annotations_project_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const [row]: { used: boolean }[] = await queryRunner.query(
      'SELECT EXISTS(SELECT 1 FROM material_versions) OR EXISTS(SELECT 1 FROM snapshot_materials) OR EXISTS(SELECT 1 FROM annotations) AS used',
    );
    if (row?.used) throw new Error('Cannot revert while materials or annotations exist');
    await queryRunner.query(`ALTER TABLE "annotations" DROP CONSTRAINT "annotations_project_fkey"`);
    await queryRunner.query(
      `ALTER TABLE "annotations" DROP CONSTRAINT "annotations_revision_fkey"`,
    );
    await queryRunner.query(`ALTER TABLE "annotations" DROP CONSTRAINT "annotations_file_fkey"`);
    await queryRunner.query(
      `ALTER TABLE "snapshot_materials" DROP CONSTRAINT "snapshot_materials_snapshot_fkey"`,
    );
    await queryRunner.query(
      `ALTER TABLE "snapshot_materials" DROP CONSTRAINT "snapshot_materials_identity_fkey"`,
    );
    await queryRunner.query(
      `ALTER TABLE "snapshot_materials" DROP CONSTRAINT "snapshot_materials_version_fkey"`,
    );
    await queryRunner.query(
      `ALTER TABLE "material_versions" DROP CONSTRAINT "material_versions_project_fkey"`,
    );
    await queryRunner.query(
      `ALTER TABLE "material_versions" DROP CONSTRAINT "material_versions_blob_fkey"`,
    );
    await queryRunner.query(`DROP INDEX "public"."annotations_project_id_idx"`);
    await queryRunner.query(`DROP TABLE "annotations"`);
    await queryRunner.query(`DROP TABLE "snapshot_materials"`);
    await queryRunner.query(`DROP INDEX "public"."material_versions_dispatch_idx"`);
    await queryRunner.query(`DROP INDEX "public"."material_versions_owner_created_idx"`);
    await queryRunner.query(`DROP TABLE "material_versions"`);
  }
}
