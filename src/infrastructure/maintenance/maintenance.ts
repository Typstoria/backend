import { lstat, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { DataSource, QueryRunner } from 'typeorm';
import type { WorkerEnvironment } from '../../config/environment';
import { withOfflineDatabase } from './offline-database';
import { boundedMaintenanceQuery } from '../database/bounded-maintenance-query';

const DAY = 86400000;
const BATCH = 1000;
export interface MaintenanceReport {
  apply: boolean;
  rows: Record<string, number>;
  files: number;
  bytes: number;
  directories: number;
}

/** Deliberately offline: a single bounded pass, no new queue, tables or background scheduler. */
export async function maintain(
  db: DataSource,
  config: WorkerEnvironment,
  apply = false,
): Promise<MaintenanceReport> {
  const report: MaintenanceReport = { apply, rows: {}, files: 0, bytes: 0, directories: 0 };
  return withOfflineDatabase(db, async (runner) => {
    const now = Date.now();
    await runner.startTransaction();
    try {
      await runner.query('SET CONSTRAINTS ALL DEFERRED');
      const change = async (name: string, sql: string, params: unknown[] = []) => {
        const result = await boundedMaintenanceQuery(runner, sql, params);
        report.rows[name] = result.rowCount ?? 0;
      };
      await change(
        'expiredArtifacts',
        `UPDATE compile_jobs SET artifact_blob_id=NULL, artifact_expires_at=NULL
        WHERE id IN (SELECT id FROM compile_jobs WHERE artifact_blob_id IS NOT NULL AND
          (artifact_expires_at<=now() OR editor_expires_at<=now()) LIMIT ${BATCH})`,
      );
      await change(
        'editorPreviews',
        `DELETE FROM compile_jobs WHERE id IN
        (SELECT id FROM compile_jobs WHERE editor_expires_at<=now() LIMIT ${BATCH})`,
      );
      await change(
        'uploads',
        `DELETE FROM staged_uploads WHERE id IN
        (SELECT id FROM staged_uploads WHERE expires_at<=now() LIMIT ${BATCH})`,
      );
      await change(
        'compileHistory',
        `DELETE FROM compile_jobs WHERE id IN (
        SELECT j.id FROM compile_jobs j WHERE j.status NOT IN ('queued','running')
        AND (j.preview_status IS NULL OR j.preview_status NOT IN ('queued','running'))
        AND j.finished_at<now()-interval '30 days' AND (j.artifact_blob_id IS NULL OR j.artifact_expires_at<=now())
        AND NOT EXISTS(SELECT 1 FROM proposal_validations v WHERE v.compile_job_id=j.id) LIMIT ${BATCH})`,
      );
      await change(
        'shares',
        `DELETE FROM template_shares WHERE id IN
        (SELECT id FROM template_shares WHERE expires_at<=now() OR revoked_at IS NOT NULL LIMIT ${BATCH})`,
      );
      await change(
        'identityChallenges',
        `DELETE FROM identity_challenges WHERE id IN
        (SELECT id FROM identity_challenges WHERE expires_at<now()-interval '1 day' LIMIT ${BATCH})`,
      );
      await change(
        'oauthRecords',
        `DELETE FROM mcp_oauth_records WHERE (model,key_hash) IN
        (SELECT model,key_hash FROM mcp_oauth_records WHERE expires_at<=now() LIMIT ${BATCH})`,
      );
      await change(
        'audit',
        `DELETE FROM audit_events WHERE id IN
        (SELECT id FROM audit_events WHERE created_at<$1 LIMIT ${BATCH})`,
        [new Date(now - config.RETENTION_AUDIT_DAYS * DAY)],
      );
      const proposalIds: { id: number }[] = await runner.query(
        `SELECT id FROM proposals
        WHERE status<>'accepted' AND expires_at<$1 ORDER BY id LIMIT ${BATCH}`,
        [new Date(now - config.RETENTION_PROPOSAL_DAYS * DAY)],
      );
      const ids = proposalIds.map((r) => r.id);
      await change(
        'proposalCompilations',
        'DELETE FROM compile_jobs WHERE proposal_id=ANY($1::int[])',
        [ids],
      );
      await change('proposals', 'DELETE FROM proposals WHERE id=ANY($1::int[])', [ids]);
      // Independent template archives have no project FK and survive this cascade.
      await change(
        'projects',
        `DELETE FROM projects WHERE id IN
        (SELECT id FROM projects WHERE deleted_at<$1 ORDER BY id LIMIT 100)`,
        [new Date(now - config.RETENTION_DELETED_PROJECT_DAYS * DAY)],
      );
      await change(
        'snapshots',
        `DELETE FROM project_snapshots s WHERE s.id IN
        (SELECT s.id FROM project_snapshots s WHERE s.created_at<now()-interval '1 day'
         AND NOT EXISTS(SELECT 1 FROM project_revisions r WHERE r.snapshot_id=s.id)
         AND NOT EXISTS(SELECT 1 FROM proposal_candidates c WHERE c.snapshot_id=s.id)
         AND NOT EXISTS(SELECT 1 FROM compile_jobs j WHERE j.snapshot_id=s.id) LIMIT ${BATCH})`,
      );
      await change(
        'materials',
        `DELETE FROM material_versions v WHERE v.id IN
        (SELECT v.id FROM material_versions v WHERE v.created_at<now()-interval '1 day'
         AND NOT EXISTS(SELECT 1 FROM snapshot_materials m WHERE m.version_id=v.id OR m.material_id=v.id) LIMIT ${BATCH})`,
      );
      await change(
        'blobs',
        `DELETE FROM blobs b WHERE b.id IN
        (SELECT b.id FROM blobs b WHERE b.created_at<now()-interval '1 day'
         AND NOT EXISTS(SELECT 1 FROM snapshot_files f WHERE f.blob_id=b.id)
         AND NOT EXISTS(SELECT 1 FROM material_versions m WHERE m.blob_id=b.id)
         AND NOT EXISTS(SELECT 1 FROM staged_uploads u WHERE u.blob_id=b.id)
         AND NOT EXISTS(SELECT 1 FROM compile_jobs j WHERE j.artifact_blob_id=b.id)
         AND NOT EXISTS(SELECT 1 FROM projects p WHERE p.preview_blob_id=b.id)
         AND NOT EXISTS(SELECT 1 FROM template_versions t WHERE t.archive_blob_id=b.id) LIMIT ${BATCH})`,
      );
      // Validate even deferred constraints before any physical deletion or a dry-run report.
      await boundedMaintenanceQuery(runner, 'SET CONSTRAINTS ALL IMMEDIATE');
      if (apply) await runner.commitTransaction();
      else {
        await collectFiles(runner, config, now, false, report);
        await runner.rollbackTransaction();
      }
    } catch (error) {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      throw error;
    }
    // Commit first: a filesystem failure leaves harmless orphan bytes for the next pass.
    if (apply) await collectFiles(runner, config, now, true, report);
    return report;
  });
}

async function entries(path: string) {
  try {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe storage root');
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
async function collectFiles(
  runner: QueryRunner,
  config: WorkerEnvironment,
  now: number,
  apply: boolean,
  report: MaintenanceReport,
) {
  const root = resolve(config.BLOB_STORAGE_PATH),
    cutoff = now - DAY;
  for (const owner of await entries(root)) {
    if (
      !owner.isDirectory() ||
      !/^[1-9]\d{0,9}$/.test(owner.name) ||
      Number(owner.name) > 2147483647
    )
      continue;
    for (const file of await entries(join(root, owner.name))) {
      if (report.files >= BATCH) break;
      if (!file.isFile() || !/^(?:[a-f0-9]{64}|\.staging-[a-f0-9-]{36})$/.test(file.name)) continue;
      const path = join(root, owner.name, file.name),
        stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.mtimeMs >= cutoff) continue;
      const rows: unknown[] = await runner.query(
        'SELECT 1 FROM blobs WHERE owner_id=$1 AND sha256=$2',
        [Number(owner.name), file.name],
      );
      if (rows.length) continue;
      if (apply) await rm(path);
      report.files++;
      report.bytes += stat.size;
    }
  }
  for (const [directory, pattern] of [
    [config.EDITOR_WORK_PATH, /^session-[A-Za-z0-9]{6}$/],
    [config.COMPILE_WORK_PATH, /^attempt-[A-Za-z0-9]{6}$/],
  ] as const) {
    for (const entry of await entries(resolve(directory))) {
      if (report.directories >= 100) break;
      if (!entry.isDirectory() || !pattern.test(entry.name)) continue;
      const path = join(resolve(directory), entry.name),
        stat = await lstat(path);
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mtimeMs >= cutoff) continue;
      // Assert the maintenance connection is still usable before touching the filesystem.
      await runner.query('SELECT 1');
      if (apply) await rm(path, { recursive: true });
      report.directories++;
    }
  }
  const gitRoot = resolve(config.GIT_STORAGE_PATH);
  for (const owner of await entries(gitRoot)) {
    if (
      !owner.isDirectory() ||
      !/^[1-9]\d{0,9}$/.test(owner.name) ||
      Number(owner.name) > 2147483647
    )
      continue;
    for (const entry of await entries(join(gitRoot, owner.name))) {
      if (report.directories >= 100) break;
      if (!entry.isDirectory() || !/^[1-9]\d{0,9}\.git$/.test(entry.name)) continue;
      const projectId = Number(entry.name.slice(0, -4));
      if (projectId > 2147483647) continue;
      const path = join(gitRoot, owner.name, entry.name),
        stat = await lstat(path);
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mtimeMs >= cutoff) continue;
      if (
        (
          (await runner.query('SELECT 1 FROM projects WHERE id=$1 AND owner_id=$2', [
            projectId,
            Number(owner.name),
          ])) as unknown[]
        ).length
      )
        continue;
      if (apply) await rm(path, { recursive: true });
      report.directories++;
    }
  }
}
