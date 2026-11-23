import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { AppConfigService } from '../../config/app-config.service';

export const MAINTENANCE_LOCK = 'typstoria:offline-maintenance';

/** Shared for the entire runtime, including storage publication before database transactions. */
@Injectable()
export class RuntimeLease implements OnModuleInit, OnModuleDestroy {
  private client?: Client;
  constructor(
    private readonly config: AppConfigService,
    private readonly db: DataSource,
  ) {}
  async onModuleInit() {
    const client = new Client({
      connectionString: this.config.environment.DATABASE_URL,
      connectionTimeoutMillis: this.config.environment.DATABASE_CONNECT_TIMEOUT_MS,
      application_name: 'typstoria-runtime-lease',
    });
    this.client = client;
    client.on('error', () => {
      new Logger(RuntimeLease.name).error('Database runtime lease lost; stopping database access');
      void (this.db.isInitialized ? this.db.destroy() : Promise.resolve())
        .catch(() => undefined)
        .finally(() => process.kill(process.pid, 'SIGTERM'));
    });
    try {
      await client.connect();
      const result = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock_shared(hashtextextended($1,0)) AS acquired',
        [MAINTENANCE_LOCK],
      );
      if (!result.rows[0]?.acquired) throw new Error('Offline maintenance is running');
    } catch (error) {
      await client.end().catch(() => undefined);
      this.client = undefined;
      throw error;
    }
  }
  async onModuleDestroy() {
    await this.client?.end();
    this.client = undefined;
  }
}
