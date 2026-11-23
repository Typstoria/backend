import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../../src/app.module';
import { configureApplication } from '../../src/bootstrap/configure-application';
import { AppConfigService } from '../../src/config/app-config.service';
import { validateEnvironment } from '../../src/config/environment';
import { MAINTENANCE_LOCK } from '../../src/infrastructure/database/runtime-lease';
import { maintain } from '../../src/infrastructure/maintenance/maintenance';
import { SessionService } from '../../src/modules/identity/application/session.service';
import { User } from '../../src/modules/identity/infrastructure/persistence/entities/user.entity';
import { BlobStorage } from '../../src/modules/files/infrastructure/blob-storage';
import { LocalBlobStorage } from '../../src/modules/files/infrastructure/local-blob-storage';
import { Blob } from '../../src/modules/files/infrastructure/persistence/entities/blob.entity';
import { StagedUpload } from '../../src/modules/files/infrastructure/persistence/entities/staged-upload.entity';
import { ProjectCreatedDto } from '../../src/modules/projects/http/projects.dto';
import { Project } from '../../src/modules/projects/infrastructure/persistence/entities/project.entity';
import { CompileJob } from '../../src/modules/compilation/infrastructure/persistence/entities/compile-job.entity';
import { Proposal } from '../../src/modules/proposals/infrastructure/persistence/entities/proposal.entity';
import { ProjectSnapshot } from '../../src/modules/revisions/infrastructure/persistence/entities/project-snapshot.entity';
import { TemplateVersion } from '../../src/modules/templates/template-version.entity';
import { pngResource, otherPngResource } from '../fixtures/resources';

const old = new Date(Date.now() - 90 * 86400000);
describe('P9 offline maintenance and storage reachability', () => {
  let app: INestApplication | undefined,
    db: DataSource,
    config: AppConfigService,
    root: string,
    storage: LocalBlobStorage,
    owner: User,
    token: string,
    project: ProjectCreatedDto;
  const http = () => request(app!.getHttpServer());
  const age = async (path: string) => utimes(path, old, old);
  const save = async (operations: object[]) => {
    const r = await http()
      .post(`/api/projects/${project.projectId}/changes`)
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({ baseRevisionId: project.revisionId, operations })
      .expect(201);
    project = { ...project, ...r.body };
    return r;
  };
  const offline = async () => {
    const options = db.options;
    await app!.close();
    app = undefined;
    db = new DataSource(options);
    await db.initialize();
  };
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'typstoria-maintenance-'));
    config = new AppConfigService(
      validateEnvironment({
        ...process.env,
        BLOB_STORAGE_PATH: join(root, 'blobs'),
        EDITOR_WORK_PATH: join(root, 'editor'),
        COMPILE_WORK_PATH: join(root, 'compile'),
        GIT_STORAGE_PATH: join(root, 'history'),
      }),
    );
    storage = new LocalBlobStorage(config);
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AppConfigService)
      .useValue(config)
      .overrideProvider(BlobStorage)
      .useValue(storage)
      .compile();
    app = module.createNestApplication({ logger: false, bodyParser: false });
    configureApplication(app);
    await app.init();
    db = app.get(DataSource);
    const email = `maintenance-${randomUUID()}@example.test`;
    owner = await db.manager.save(User, {
      email,
      normalizedEmail: email,
      emailVerifiedAt: new Date(),
    });
    token = (await app.get(SessionService).create(owner, 'Maintenance tests')).accessToken;
    project = (
      await http()
        .post('/api/projects')
        .auth(token, { type: 'bearer' })
        .set('Idempotency-Key', randomUUID())
        .send({ title: 'Retained history' })
        .expect(201)
    ).body as ProjectCreatedDto;
  });
  afterEach(async () => {
    try {
      if (db?.isInitialized && owner) await db.manager.delete(User, { id: owner.id });
    } finally {
      await app?.close();
      if (!app && db?.isInitialized) await db.destroy();
      await rm(root, { recursive: true, force: true });
    }
  });
  it('refuses maintenance while a runtime is alive and refuses runtime startup during maintenance', async () => {
    await expect(maintain(db, config.environment, true)).rejects.toThrow('Stop API');
    await offline();
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [MAINTENANCE_LOCK]);
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AppConfigService)
      .useValue(config)
      .compile();
    const blocked = module.createNestApplication({ logger: false, bodyParser: false });
    try {
      await expect(blocked.init()).rejects.toThrow('Offline maintenance');
    } finally {
      await blocked.close();
      await runner.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [MAINTENANCE_LOCK]);
      await runner.release();
    }
  });
  it('retains cover bytes after PDF history cleanup and retains queued preview work', async () => {
    const stored = await storage.put(owner.id, pngResource);
    const cover = await db.manager.save(Blob, {
      ...stored,
      ownerId: owner.id,
      mediaType: 'image/png',
      createdAt: old,
    });
    const task = (
      await http()
        .post(`/api/projects/${project.projectId}/compilations`)
        .auth(token, { type: 'bearer' })
        .send({ revisionId: project.revisionId })
        .expect(202)
    ).body as { id: number };
    await db.manager.update(
      CompileJob,
      { id: task.id },
      {
        status: 'succeeded',
        finishedAt: old,
        previewStatus: 'queued',
        previewAvailableAt: old,
      },
    );
    await db.manager.update(
      Project,
      { id: project.projectId },
      {
        previewBlobId: cover.id,
        previewRevisionId: project.revisionId,
        previewJobId: task.id,
        previewVersion: stored.sha256,
      },
    );
    await age(join(root, 'blobs', stored.storageKey));
    await offline();
    await maintain(db, config.environment, true);
    expect(await db.manager.countBy(CompileJob, { id: task.id })).toBe(1);
    await db.manager.update(CompileJob, { id: task.id }, { previewStatus: 'ready' });
    await maintain(db, config.environment, true);
    expect(await db.manager.countBy(CompileJob, { id: task.id })).toBe(0);
    expect(await db.manager.countBy(Blob, { id: cover.id })).toBe(1);
    expect(await storage.read(owner.id, stored)).toEqual(pngResource);
  });
  it('rolls back a dry run, then frees expired artifacts/uploads and orphan bytes while retaining historical files', async () => {
    const attached = (
      await http()
        .post(`/api/projects/${project.projectId}/uploads`)
        .auth(token, { type: 'bearer' })
        .attach('file', pngResource, { filename: 'retained.png', contentType: 'image/png' })
        .expect(201)
    ).body as { uploadId: number };
    await save([{ type: 'attachFile', uploadId: attached.uploadId, path: 'assets/retained.png' }]);
    const oldRevision = project.revisionId;
    const historical = (
      await http()
        .get(`/api/projects/${project.projectId}/state`)
        .auth(token, { type: 'bearer' })
        .expect(200)
    ).body.tree.find((f: { path: string }) => f.path === 'assets/retained.png') as {
      fileId: number;
      sha256: string;
    };
    await save([{ type: 'deleteFile', fileId: historical.fileId }]);
    const unused = (
      await http()
        .post(`/api/projects/${project.projectId}/uploads`)
        .auth(token, { type: 'bearer' })
        .attach('file', otherPngResource, { filename: 'unused.png', contentType: 'image/png' })
        .expect(201)
    ).body as { uploadId: number; sha256: string };
    await db.manager.update(StagedUpload, { projectId: project.projectId }, { expiresAt: old });
    const job = (
      await http()
        .post(`/api/projects/${project.projectId}/compilations`)
        .auth(token, { type: 'bearer' })
        .send({ revisionId: project.revisionId })
        .expect(202)
    ).body as { id: number };
    const source = await db.manager.findOneByOrFail(Blob, {
      ownerId: owner.id,
      sha256: historical.sha256,
    });
    await db.manager.update(
      CompileJob,
      { id: job.id },
      { status: 'succeeded', artifactBlobId: source.id, artifactExpiresAt: old },
    );
    await db.manager.update(Blob, { ownerId: owner.id }, { createdAt: old });
    const unusedPath = join(root, 'blobs', String(owner.id), unused.sha256);
    await age(unusedPath);
    const retainedPath = join(root, 'blobs', String(owner.id), historical.sha256);
    await age(retainedPath);
    const orphan = await storage.put(
      owner.id,
      Buffer.from('Publication before a failed transaction'),
    );
    const orphanPath = join(root, 'blobs', orphan.storageKey);
    await age(orphanPath);
    const young = await storage.put(owner.id, Buffer.from('Fresh orphan gets a grace period'));
    const outside = join(root, 'outside');
    await writeFile(outside, 'Do not follow symlinks');
    const link = join(root, 'blobs', String(owner.id), 'f'.repeat(64));
    await symlink(outside, link);
    await offline();
    const dry = await maintain(db, config.environment);
    expect(dry).toMatchObject({
      apply: false,
      files: 2,
      rows: { expiredArtifacts: 1, uploads: 2, blobs: 1 },
    });
    await access(unusedPath);
    await access(orphanPath);
    expect(
      (await db.manager.findOneByOrFail(CompileJob, { id: job.id })).artifactExpiresAt,
    ).toEqual(old);
    // Real filesystem failure after SQL commit leaves bytes for a later retry.
    const ownerDirectory = join(root, 'blobs', String(owner.id));
    await chmod(ownerDirectory, 0o500);
    try {
      await expect(maintain(db, config.environment, true)).rejects.toThrow();
    } finally {
      await chmod(ownerDirectory, 0o700);
    }
    expect(await db.manager.countBy(StagedUpload, { projectId: project.projectId })).toBe(0);
    expect(await db.manager.countBy(Blob, { ownerId: owner.id, sha256: unused.sha256 })).toBe(0);
    await access(unusedPath);
    await access(orphanPath);
    const actual = await maintain(db, config.environment, true);
    expect(actual.files).toBe(2);
    await expect(access(unusedPath)).rejects.toThrow();
    await expect(access(orphanPath)).rejects.toThrow();
    expect(await readFile(retainedPath)).toEqual(pngResource);
    await access(join(root, 'blobs', young.storageKey));
    expect(await readFile(outside, 'utf8')).toBe('Do not follow symlinks');
    expect(
      (await db.manager.findOneByOrFail(CompileJob, { id: job.id })).artifactExpiresAt,
    ).toBeNull();
    const counts: { count: string }[] = await db.query(
      'SELECT count(*) FROM project_revisions WHERE project_id=$1 AND id=$2',
      [project.projectId, oldRevision],
    );
    expect(counts[0]?.count).toBe('1');
    expect((await maintain(db, config.environment, true)).files).toBe(0);
  });
  it('purges expired rejected candidates and tombstones while retaining accepted history and independent templates', async () => {
    await save([
      { type: 'updateText', fileId: project.mainFileId, content: '= Keep this revision' },
    ]);
    const template = (
      await http()
        .post(`/api/projects/${project.projectId}/template-versions`)
        .auth(token, { type: 'bearer' })
        .send({
          title: 'Independent archive',
          revisionId: project.revisionId,
          includeContext: false,
        })
        .expect(201)
    ).body as { id: number };
    const proposal = (
      await http()
        .post(`/api/projects/${project.projectId}/proposals`)
        .auth(token, { type: 'bearer' })
        .set('Idempotency-Key', randomUUID())
        .send({
          baseRevisionId: project.revisionId,
          summary: 'Unused candidate',
          operations: [
            { type: 'updateText', fileId: project.mainFileId, content: '= Rejected text' },
          ],
        })
        .expect(201)
    ).body as { id: number };
    await http()
      .post(`/api/projects/${project.projectId}/proposals/${proposal.id}/validate`)
      .auth(token, { type: 'bearer' })
      .send({ expectedProposalVersion: 1 })
      .expect(202);
    await db.manager.update(Proposal, { id: proposal.id }, { status: 'rejected', expiresAt: old });
    await db.manager.update(ProjectSnapshot, { projectId: project.projectId }, { createdAt: old });
    await db.manager.update(Blob, { ownerId: owner.id }, { createdAt: old });
    await offline();
    const report = await maintain(db, config.environment, true);
    expect(report.rows).toMatchObject({ proposals: 1, snapshots: 1 });
    expect(await db.manager.countBy(Project, { id: project.projectId })).toBe(1);
    expect(await db.manager.countBy(ProjectSnapshot, { projectId: project.projectId })).toBe(2);
    await db.manager.update(Project, { id: project.projectId }, { deletedAt: old });
    const repo = join(root, 'history', String(owner.id), `${project.projectId}.git`);
    await mkdir(repo, { recursive: true });
    await age(repo);
    const staleEditor = join(root, 'editor', 'session-Abc123');
    await mkdir(staleEditor, { recursive: true });
    await age(staleEditor);
    const freshEditor = join(root, 'editor', 'session-Def456');
    await mkdir(freshEditor, { recursive: true });
    const result = await maintain(db, config.environment, true);
    expect(result.rows.projects).toBe(1);
    expect(result.directories).toBe(2);
    await expect(access(repo)).rejects.toThrow();
    await expect(access(staleEditor)).rejects.toThrow();
    await access(freshEditor);
    const archived = await db.manager.findOneByOrFail(TemplateVersion, { id: template.id });
    const blob = await db
      .getRepository(Blob)
      .createQueryBuilder('b')
      .addSelect('b.storageKey')
      .where('b.id=:id', { id: archived.archiveBlobId })
      .getOneOrFail();
    expect((await storage.read(owner.id, blob)).subarray(0, 2).toString()).toBe('PK');
  });
});
