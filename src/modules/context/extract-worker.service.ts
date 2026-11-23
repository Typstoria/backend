import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { DataSource, MoreThan } from 'typeorm';
import { BlobStorage } from '../files/infrastructure/blob-storage';
import { Blob } from '../files/infrastructure/persistence/entities/blob.entity';
import { MaterialVersion } from './material-version.entity';
import { extractMaterial, PARSER_FINGERPRINT } from './material-parser';

@Injectable()
export class ExtractWorker {
  constructor(
    private readonly db: DataSource,
    private readonly storage: BlobStorage,
  ) {}
  async process(): Promise<void> {
    await this.db.query(
      `UPDATE material_versions SET status=CASE WHEN attempts>=3 THEN 'failed' ELSE 'pending' END, error_code=CASE WHEN attempts>=3 THEN 'WORKER_LOST' ELSE NULL END,lease_token=NULL,lease_expires_at=NULL WHERE status='running' AND lease_expires_at<now()`,
    );
    const token = randomUUID();
    const version = await this.db.transaction(async (manager) => {
      const row = await manager
        .getRepository(MaterialVersion)
        .createQueryBuilder('version')
        .innerJoin(
          'projects',
          'project',
          'project.id=version.project_id AND project.deleted_at IS NULL',
        )
        .where("version.status='pending' AND version.available_at <= now() AND version.attempts<3")
        .orderBy('version.id', 'ASC')
        .limit(1)
        .setLock('pessimistic_write', undefined, ['version'])
        .setOnLocked('skip_locked')
        .getOne();
      if (!row) return null;
      await manager.update(
        MaterialVersion,
        { id: row.id },
        {
          status: 'running',
          attempts: row.attempts + 1,
          leaseToken: token,
          leaseExpiresAt: new Date(Date.now() + 60000),
        },
      );
      return row;
    });
    if (!version) return;
    try {
      const blob = await this.db
        .getRepository(Blob)
        .createQueryBuilder('blob')
        .addSelect('blob.storageKey')
        .where('blob.id=:id AND blob.ownerId=:owner', {
          id: version.blobId,
          owner: version.ownerId,
        })
        .getOneOrFail();
      const chunks = await extractMaterial(
        await this.storage.read(version.ownerId, blob),
        version.filename,
      );
      await this.db.manager.update(
        MaterialVersion,
        { id: version.id, leaseToken: token, leaseExpiresAt: MoreThan(new Date()) },
        {
          status: 'ready',
          chunks,
          errorCode: null,
          parserFingerprint: PARSER_FINGERPRINT,
          leaseToken: null,
          leaseExpiresAt: null,
        },
      );
    } catch (error) {
      const known = [
        'EXTRACTION_LIMIT',
        'INVALID_XLSX',
        'NO_TEXT_LAYER',
        'PARSER_UNAVAILABLE',
        'PDF_EXTRACTION_FAILED',
        'EXTRACTION_TIMEOUT',
        'EXTRACTION_FAILED',
      ];
      const code =
        error instanceof Error && known.includes(error.message)
          ? error.message
          : 'STORAGE_UNAVAILABLE';
      const retry =
        ['STORAGE_UNAVAILABLE', 'PARSER_UNAVAILABLE'].includes(code) && version.attempts < 2;
      await this.db.manager.update(
        MaterialVersion,
        { id: version.id, leaseToken: token, leaseExpiresAt: MoreThan(new Date()) },
        {
          status: retry ? 'pending' : 'failed',
          chunks: [],
          errorCode: code,
          parserFingerprint: PARSER_FINGERPRINT,
          leaseToken: null,
          leaseExpiresAt: null,
          availableAt: new Date(Date.now() + 10000),
        },
      );
    }
  }
}
