import 'reflect-metadata';
import 'dotenv/config';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { validateWorkerEnvironment } from '../config/environment';
import { AppConfigService } from '../config/app-config.service';
import db from '../infrastructure/database/data-source';
import { withOfflineDatabase } from '../infrastructure/maintenance/offline-database';
import { LocalBlobStorage } from '../modules/files/infrastructure/local-blob-storage';
import {
  materializeCatalog,
  sealCatalog,
} from '../modules/compilation/infrastructure/typst-catalog';

async function main() {
  const args = process.argv.slice(2),
    docker = args.includes('--docker'),
    destinations = args.filter((arg) => arg !== '--docker');
  if (destinations.length !== 1 || destinations[0]!.startsWith('--'))
    throw new Error('Pass one new backup directory and optionally --docker');
  const settings = validateWorkerEnvironment(process.env),
    config = new AppConfigService(settings);
  const target = resolve(destinations[0]!),
    temporary = target + '.partial-' + randomUUID();
  for (const root of [
    config.blobStoragePath,
    config.gitStoragePath,
    config.compileWorkPath,
    config.editorWorkPath,
    ...(config.typstCatalogPath ? [config.typstCatalogPath] : []),
  ]) {
    const rel = relative(resolve(root), target);
    if (!rel || (!rel.startsWith('..' + sep) && rel !== '..' && !rel.startsWith(sep)))
      throw new Error('Backup must be outside runtime storage');
  }
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  // Reserve the final name, so another backup cannot overwrite it with rename.
  await mkdir(target, { mode: 0o700 });
  let completed = false;
  try {
    await mkdir(temporary, { mode: 0o700 });
    await db.initialize();
    const result = await withOfflineDatabase(db, async (runner) => {
      const url = new URL(settings.DATABASE_URL);
      if (docker && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
        throw new Error('Docker backup requires a local database');
      const args = [
        '-Fc',
        '--no-owner',
        '-U',
        decodeURIComponent(url.username),
        '-d',
        decodeURIComponent(url.pathname.slice(1)),
      ];
      const child = spawn(
        docker ? 'docker' : 'pg_dump',
        docker ? ['compose', 'exec', '-T', 'db', 'pg_dump', ...args] : args,
        {
          env: {
            ...process.env,
            PGHOST: url.hostname,
            PGPORT: url.port || '5432',
            PGPASSWORD: decodeURIComponent(url.password),
            ...(url.searchParams.has('sslmode')
              ? { PGSSLMODE: url.searchParams.get('sslmode')! }
              : {}),
            ...(url.searchParams.has('options')
              ? { PGOPTIONS: url.searchParams.get('options')! }
              : {}),
          },
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      const finished = new Promise<void>((resolveDump, reject) => {
        child.once('error', () => reject(new Error('PostgreSQL dump unavailable')));
        child.once('close', (code) =>
          code === 0 ? resolveDump() : reject(new Error('PostgreSQL dump failed')),
        );
      });
      await Promise.all([
        pipeline(
          child.stdout!,
          createWriteStream(resolve(temporary, 'database.dump'), { flags: 'wx', mode: 0o600 }),
        ),
        finished,
      ]);
      const source = new LocalBlobStorage(config),
        destination = new LocalBlobStorage({
          blobStoragePath: resolve(temporary, 'blobs'),
        } as AppConfigService);
      const blobs: { ownerId: number; storageKey: string; sha256: string; sizeBytes: number }[] =
        await runner.query(
          'SELECT owner_id AS "ownerId",storage_key AS "storageKey",sha256,size_bytes AS "sizeBytes" FROM blobs ORDER BY owner_id,id',
        );
      let sizeBytes = 0;
      for (const blob of blobs) {
        await runner.query('SELECT 1');
        await destination.put(blob.ownerId, await source.read(blob.ownerId, blob));
        sizeBytes += blob.sizeBytes;
      }
      await mkdir(resolve(temporary, 'blobs'), { recursive: true, mode: 0o700 });
      const hash = createHash('sha256');
      for await (const bytes of createReadStream(resolve(temporary, 'database.dump')))
        hash.update(bytes);
      let catalogSha256: string | null = null;
      if (config.typstCatalogPath) {
        const directory = resolve(temporary, 'catalog');
        catalogSha256 = await materializeCatalog(config.typstCatalogPath, directory);
        if ((await sealCatalog(directory)).sha256 !== catalogSha256)
          throw new Error('Catalog backup integrity failure');
      }
      const manifest = {
        format: 1,
        createdAt: new Date().toISOString(),
        blobs: blobs.length,
        blobBytes: sizeBytes,
        catalogSha256,
        dumpSha256: hash.digest('hex'),
        migrations: await runner.query('SELECT name FROM typeorm_migrations ORDER BY id'),
        git: 'Rebuild from PostgreSQL snapshots after restore',
        secrets: 'Restore environment and app keys from separate protected storage',
      };
      await writeFile(
        resolve(temporary, 'manifest.json'),
        JSON.stringify(manifest, null, 2) + '\n',
        { mode: 0o600 },
      );
      await runner.query('SELECT 1');
      await rename(temporary, target);
      completed = true;
      return { directory: target, blobs: blobs.length, blobBytes: sizeBytes };
    });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    if (db.isInitialized) await db.destroy();
    await rm(temporary, { recursive: true, force: true });
    if (!completed) await rmdir(target).catch(() => undefined);
  }
}
void main().catch((error: unknown) => {
  const message =
    error instanceof Error &&
    /^(Stop API|Other database|Pass one|Backup must|Apply database|Docker backup)/.test(
      error.message,
    )
      ? error.message
      : 'System backup failed; check database tools, source blob integrity and the new destination directory';
  process.stderr.write(message + '\n');
  process.exitCode = 1;
});
