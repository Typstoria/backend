import type { MigrationInterface, QueryRunner } from 'typeorm';

export class BackupProjectDirectory1796130000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE "backup_targets" ADD "directory" varchar(100)');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE "backup_targets" DROP COLUMN "directory"');
  }
}
