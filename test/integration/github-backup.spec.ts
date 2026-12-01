import { validateEnvironment } from '../../src/config/environment';
import 'dotenv/config';
import { randomUUID, generateKeyPairSync, createHmac } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, type ThrottlerStorageService } from '@nestjs/throttler';
import request from 'supertest';
import { DataSource, In } from 'typeorm';
import { AppModule } from '../../src/app.module';
import { configureApplication } from '../../src/bootstrap/configure-application';
import { AppConfigService } from '../../src/config/app-config.service';
import { BlobStorage } from '../../src/modules/files/infrastructure/blob-storage';
import { LocalBlobStorage } from '../../src/modules/files/infrastructure/local-blob-storage';
import { User } from '../../src/modules/identity/infrastructure/persistence/entities/user.entity';
import { SessionService } from '../../src/modules/identity/application/session.service';
import { ProjectCreatedDto } from '../../src/modules/projects/http/projects.dto';
import {
  BackupRun,
  GithubConnection,
  BackupTarget,
} from '../../src/modules/backup/backup.entities';
import { BackupRunDto } from '../../src/modules/backup/backup.dto';
import { BackupWorker } from '../../src/modules/backup/backup-worker.service';
import { GithubConnections } from '../../src/modules/backup/github-connections.service';
import { GithubApi } from '../../src/modules/backup/github-api';
import { ProjectRevision } from '../../src/modules/revisions/infrastructure/persistence/entities/project-revision.entity';
import { ANNOTATIONS_PATH } from '../../src/modules/transfer/bundle';
import { writeZip } from '../../src/modules/transfer/zip';
import { FakeGithub } from '../fixtures/github';

const webhookSecret = 'webhook-test-secret-which-is-long-enough';
describe('P8 GitHub App and one-way backup through controlled HTTP', () => {
  let app: INestApplication,
    db: DataSource,
    root: string,
    token: string,
    owner: User,
    project: ProjectCreatedDto,
    accounts: number[],
    remote: FakeGithub,
    worker: BackupWorker;
  const http = () => request(app.getHttpServer());
  const path = () => `/api/projects/${project.projectId}/backup`;
  const account = async () => {
    const email = `backup-${randomUUID()}@example.test`;
    const user = await db.manager.save(User, {
      email,
      normalizedEmail: email,
      emailVerifiedAt: new Date(),
    });
    accounts.push(user.id);
    return {
      user,
      token: (await app.get(SessionService).create(user, 'Backup tests')).accessToken,
    };
  };
  const start = async (bearer = token) =>
    (
      await http()
        .get('/api/integrations/github/install-url')
        .auth(bearer, { type: 'bearer' })
        .expect(200)
    ).body as { state: string };
  const connect = async () => {
    const begin = await start();
    return http()
      .post('/api/integrations/github/connect')
      .auth(token, { type: 'bearer' })
      .send({ state: begin.state, code: 'one-use-oauth-code', installationId: '100' })
      .expect(201);
  };
  const configure = async (extra = {}) => {
    await connect();
    return http()
      .put(path())
      .auth(token, { type: 'bearer' })
      .send({ repositoryId: '5000000000', branch: 'typstoria/document', ...extra })
      .expect(200);
  };
  const run = async () =>
    (await http().post(`${path()}/runs`).auth(token, { type: 'bearer' }).send({}).expect(202))
      .body as BackupRunDto;
  const save = async (content: string) => {
    const saved = await http()
      .post(`/api/projects/${project.projectId}/changes`)
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({
        baseRevisionId: project.revisionId,
        operations: [{ type: 'updateText', fileId: project.mainFileId, content }],
      })
      .expect(201);
    project = { ...project, ...saved.body };
  };
  const status = (id: number) =>
    http().get(`${path()}/runs/${id}`).auth(token, { type: 'bearer' }).expect(200);
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'typstoria-github-'));
    const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    });
    const keyPath = join(root, 'app.pem');
    await writeFile(keyPath, key, { mode: 0o600 });
    Object.assign(process.env, {
      GITHUB_APP_ID: '1',
      GITHUB_APP_SLUG: 'typstoria-test',
      GITHUB_CLIENT_ID: 'test-client',
      GITHUB_CLIENT_SECRET: 'test-client-secret',
      GITHUB_APP_PRIVATE_KEY_PATH: keyPath,
      GITHUB_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64url'),
      GITHUB_WEBHOOK_SECRET: webhookSecret,
    });
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AppConfigService)
      .useValue(new AppConfigService(validateEnvironment({ ...process.env })))
      .overrideProvider(BlobStorage)
      .useValue(new LocalBlobStorage({ blobStoragePath: join(root, 'blobs') } as AppConfigService))
      .compile();
    app = module.createNestApplication({ logger: false, bodyParser: false });
    configureApplication(app);
    await app.init();
    db = app.get(DataSource);
    worker = app.get(BackupWorker);
  });
  beforeEach(async () => {
    accounts = [];
    remote = new FakeGithub();
    jest.spyOn(globalThis, 'fetch').mockImplementation(remote.fetch);
    app.get<ThrottlerStorageService>(ThrottlerStorage).onApplicationShutdown();
    const who = await account();
    owner = who.user;
    token = who.token;
    project = (
      await http()
        .post('/api/projects')
        .auth(token, { type: 'bearer' })
        .set('Idempotency-Key', randomUUID())
        .send({ title: 'Backup source' })
        .expect(201)
    ).body as ProjectCreatedDto;
    await save('= Saved revision');
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await db.manager.delete(User, { id: In(accounts) });
  });
  afterAll(async () => {
    await app?.close();
    if (root) await rm(root, { recursive: true, force: true });
    for (const key of [
      'GITHUB_APP_ID',
      'GITHUB_APP_SLUG',
      'GITHUB_CLIENT_ID',
      'GITHUB_CLIENT_SECRET',
      'GITHUB_APP_PRIVATE_KEY_PATH',
      'GITHUB_TOKEN_ENCRYPTION_KEY',
      'GITHUB_WEBHOOK_SECRET',
    ])
      delete process.env[key];
  });
  it('backs up a project directory on the default branch and preserves separate repository changes', async () => {
    const github = app.get(GithubApi);
    const repository = 'owner/backup';
    const install = 'ghs-installation-token';
    const directory = `typstoria-project-${project.projectId}`;
    const date = '2026-11-23T00:00:00Z';
    const seed = await github.commit(
      install,
      repository,
      [{ path: 'README.md', bytes: Buffer.from('Repository README') }],
      null,
      'seed',
      date,
      new Set(),
    );
    remote.refs.set('main', seed);
    await configure({ branch: 'main', existingBranch: true });
    const repositoryList = await http()
      .get('/api/integrations/github/repositories')
      .auth(token, { type: 'bearer' })
      .expect(200);
    expect(repositoryList.body.items[0]).toMatchObject({ defaultBranch: 'main' });
    await http()
      .get('/api/integrations/github/repositories/5000000000/branches')
      .auth(token, { type: 'bearer' })
      .expect(200, { items: ['main'], nextPage: null });
    const first = await run();
    await worker.process(first.id);
    expect((await status(first.id)).body.status).toBe('succeeded');
    const firstCommit = remote.refs.get('main')!;
    expect(remote.commits.get(firstCommit)?.parents).toEqual([seed]);
    expect(remote.contents(firstCommit).get('README.md')).toEqual(Buffer.from('Repository README'));
    expect(remote.contents(firstCommit).has(directory + '/main.typ')).toBe(true);

    const root = String(remote.commits.get(firstCommit)!.tree);
    const tree = remote.trees.get(root)!;
    const changedReadme = Buffer.from('Independent README edit');
    const editedRoot = await github.commit(
      install,
      repository,
      [{ path: 'README.md', bytes: changedReadme }],
      firstCommit,
      'edit readme',
      date,
      new Set(),
    );
    const readmeObject = remote.trees.get(String(remote.commits.get(editedRoot)!.tree))![0]!;
    remote.trees.set(
      editedRoot,
      tree.map((entry) => (entry.path === 'README.md' ? readmeObject : entry)),
    );
    remote.commits.set(editedRoot, { ...remote.commits.get(editedRoot)!, tree: editedRoot });
    remote.refs.set('main', editedRoot);
    await save('= Updated backup');
    const second = await run();
    await worker.process(second.id);
    expect((await status(second.id)).body.status).toBe('succeeded');
    const latest = remote.refs.get('main')!;
    expect(remote.commits.get(latest)?.parents).toEqual([editedRoot]);
    expect(remote.contents(latest).get('README.md')).toEqual(changedReadme);
    expect(remote.contents(latest).get(directory + '/main.typ')).toEqual(
      Buffer.from('= Updated backup'),
    );

    const external = await github.commit(
      install,
      repository,
      [{ path: 'main.typ', bytes: Buffer.from('External edit inside the backup') }],
      latest,
      'edit project',
      date,
      new Set(),
      undefined,
      { path: directory, baseTree: String(remote.commits.get(latest)!.tree) },
    );
    remote.refs.set('main', external);
    await save('= Unpublished revision');
    const third = await run();
    await worker.process(third.id);
    expect((await status(third.id)).body.status).toBe('conflict');
    expect(remote.refs.get('main')).toBe(external);
  });

  it('returns JSON null before a backup target has been configured', async () => {
    const result = await http()
      .get(path())
      .auth(token, { type: 'bearer' })
      .expect('Content-Type', /application\/json/)
      .expect(200);
    expect(result.body).toBeNull();
  });
  it('binds OAuth state to its owner/web credential and installation, consumes state once and encrypts tokens', async () => {
    const begin = await start(),
      other = await account();
    await http()
      .post('/api/integrations/github/connect')
      .auth(other.token, { type: 'bearer' })
      .send({ state: begin.state, code: 'forged', installationId: '100' })
      .expect(400);
    const anotherSession = (await app.get(SessionService).create(owner, 'another session'))
      .accessToken;
    await http()
      .post('/api/integrations/github/connect')
      .auth(anotherSession, { type: 'bearer' })
      .send({ state: begin.state, code: 'forged', installationId: '100' })
      .expect(400);
    expect(remote.requests).toHaveLength(0);
    await http()
      .post('/api/integrations/github/connect')
      .auth(token, { type: 'bearer' })
      .send({ state: begin.state, code: 'valid', installationId: '100' })
      .expect(201);
    await http()
      .post('/api/integrations/github/connect')
      .auth(token, { type: 'bearer' })
      .send({ state: begin.state, code: 'repeat', installationId: '100' })
      .expect(400);
    const row = await db
      .getRepository(GithubConnection)
      .createQueryBuilder('connection')
      .addSelect(['connection.accessToken', 'connection.refreshToken'])
      .where('connection.ownerId=:id', { id: owner.id })
      .getOneOrFail();
    expect(row.accessToken).toMatch(/^v1\./);
    expect(row.accessToken).not.toContain('ghu-');
    expect(row.refreshToken).not.toContain('ghr-');
    const metadata = await http()
      .get('/api/integrations/github')
      .auth(token, { type: 'bearer' })
      .expect(200);
    expect(JSON.stringify(metadata.body)).not.toMatch(/ghu-|ghr-|accessToken|refreshToken/);
    expect(
      (
        await http()
          .get('/api/integrations/github/repositories')
          .auth(token, { type: 'bearer' })
          .expect(200)
      ).body.items,
    ).toEqual([{ id: '5000000000', name: 'owner/backup', private: true, defaultBranch: 'main' }]);
    remote.installationAllowed = false;
    const next = await start();
    await http()
      .post('/api/integrations/github/connect')
      .auth(token, { type: 'bearer' })
      .send({ state: next.state, code: 'wrong-installation', installationId: '999' })
      .expect(503);
  });
  it('backs up accepted snapshots automatically without context by default and reuses unchanged Git blobs', async () => {
    await http()
      .post(`/api/projects/${project.projectId}/changes`)
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({
        baseRevisionId: project.revisionId,
        operations: [{ type: 'updateContext', content: 'private hidden context' }],
      })
      .expect(201)
      .then((r) => {
        project = { ...project, ...r.body };
      });
    await configure();
    const selected = await run();
    expect((await run()).id).toBe(selected.id);
    await worker.process(selected.id);
    const result = (await status(selected.id)).body as BackupRunDto;
    expect(result.status).toBe('succeeded');
    expect(
      remote.contents(result.commitSha!).get('.typstoria/transfer.json')!.toString(),
    ).not.toContain('private hidden context');
    expect(
      JSON.parse(remote.contents(result.commitSha!).get('.typstoria/transfer.json')!.toString()),
    ).not.toHaveProperty('contextText');
    const uploaded = remote.blobUploads;
    await http()
      .post(`/api/projects/${project.projectId}/changes`)
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({
        baseRevisionId: project.revisionId,
        operations: [{ type: 'updateContext', content: 'new private context' }],
      })
      .expect(201)
      .then((r) => {
        project = { ...project, ...r.body };
      });
    await worker.poll();
    expect(remote.published).toHaveLength(2);
    expect(remote.blobUploads).toBe(uploaded);
    expect(await db.manager.countBy(ProjectRevision, { projectId: project.projectId })).toBe(4);
  });
  it('includes context/materials only after explicit selection and keeps backup history separate from source revisions', async () => {
    const material = await http()
      .post(`/api/projects/${project.projectId}/material-versions`)
      .auth(token, { type: 'bearer' })
      .attach('file', Buffer.from('research facts'), 'research.txt')
      .expect(201);
    await http()
      .post(`/api/projects/${project.projectId}/changes`)
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({
        baseRevisionId: project.revisionId,
        operations: [
          { type: 'updateContext', content: 'allowed context' },
          { type: 'attachMaterial', versionId: material.body.versionId },
        ],
      })
      .expect(201)
      .then((r) => {
        project = { ...project, ...r.body };
      });
    const preview = await http()
      .get(`${path()}/contents`)
      .query({ includeContext: 'true' })
      .auth(token, { type: 'bearer' })
      .expect(200);
    expect(preview.body.materials).toEqual(['research.txt']);
    await configure({ includeContext: true });
    const queued = await run();
    await worker.process(queued.id);
    const done = (await status(queued.id)).body as BackupRunDto;
    const files = remote.contents(done.commitSha!);
    expect(JSON.parse(files.get('.typstoria/transfer.json')!.toString())).toMatchObject({
      contextText: 'allowed context',
      materials: [{ filename: 'research.txt' }],
    });
    expect(files.get('.typstoria/materials/0')!.toString()).toBe('research facts');
    expect(await db.manager.countBy(ProjectRevision, { projectId: project.projectId })).toBe(3);
  });
  it('captures opted-in annotation changes without a new revision and restores a committed tree', async () => {
    const notesPath = `/api/projects/${project.projectId}/annotations`;
    const note = await http()
      .post(notesPath)
      .auth(token, { type: 'bearer' })
      .send({
        revisionId: project.revisionId,
        anchor: { fileId: project.mainFileId, start: 2, end: 7, quote: 'Saved' },
        body: 'Before edit',
      })
      .expect(201);
    await configure({ includeAnnotations: true });
    const preview = await http()
      .get(`${path()}/contents`)
      .query({ includeAnnotations: true })
      .auth(token, { type: 'bearer' })
      .expect(200);
    expect(preview.body).toMatchObject({
      includeContext: false,
      includeAnnotations: true,
      annotationCount: 1,
    });
    const first = await run();
    expect((await run()).id).toBe(first.id);
    await http()
      .patch(`${notesPath}/${note.body.id}`)
      .auth(token, { type: 'bearer' })
      .send({ expectedAnnotationVersion: 1, body: 'After edit', status: 'resolved' })
      .expect(200);
    await worker.process(first.id);
    const firstCommit = (await status(first.id)).body.commitSha as string;
    const firstNotes = remote.contents(firstCommit).get(ANNOTATIONS_PATH)!;
    expect(firstNotes.toString()).toContain('Before edit');

    await worker.poll();
    const updatedCommit = remote.published.at(-1)!;
    expect(remote.published).toHaveLength(2);
    const tree = remote.contents(updatedCommit);
    expect(JSON.parse(tree.get(ANNOTATIONS_PATH)!.toString())).toMatchObject([
      { body: 'After edit', status: 'resolved' },
    ]);
    const archive = await writeZip(
      [...tree].map(([path, bytes]) => ({ path: `repo-commit/${path}`, bytes })),
    );
    const restored = await http()
      .post('/api/projects/import')
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .field('title', 'Restored git tree')
      .attach('file', archive, 'backup.zip')
      .expect(201);
    const restoredNotes = await http()
      .get(`/api/projects/${restored.body.projectId}/annotations`)
      .auth(token, { type: 'bearer' })
      .expect(200);
    expect(restoredNotes.body.items).toMatchObject([
      { body: 'After edit', status: 'resolved', position: { state: 'attached' } },
    ]);
    await http()
      .delete(`${notesPath}/${note.body.id}`)
      .auth(token, { type: 'bearer' })
      .send({ expectedAnnotationVersion: 2 })
      .expect(204);
    await worker.poll();
    expect(
      JSON.parse(remote.contents(remote.published.at(-1)!).get(ANNOTATIONS_PATH)!.toString()),
    ).toEqual([]);
    await worker.poll();
    expect(remote.published).toHaveLength(3);
    expect(await db.manager.countBy(ProjectRevision, { projectId: project.projectId })).toBe(2);
  });
  it('detects a remote change during publish with atomic beforeOid and never force-updates it', async () => {
    await configure();
    const first = await run();
    await worker.process(first.id);
    await save('= Next accepted');
    const second = await run();
    remote.onAdvance = async () => {
      remote.refs.set('typstoria/document', 'e'.repeat(40));
    };
    await worker.process(second.id);
    expect((await status(second.id)).body).toMatchObject({
      status: 'conflict',
      errorCode: 'REMOTE_DIVERGED',
    });
    expect(remote.refs.get('typstoria/document')).toBe('e'.repeat(40));
    const update = remote.requests.filter((r) => r.url.endsWith('/graphql')).at(-1)!.body
      .variables as { input: { refUpdates: { force: boolean; beforeOid: string }[] } };
    expect(update.input.refUpdates[0]).toMatchObject({
      force: false,
      beforeOid: (await status(first.id)).body.commitSha,
    });
  });
  it('recovers a lost response after a successful remote update without creating another commit', async () => {
    await configure();
    const queued = await run();
    remote.failAfterPublish = true;
    await worker.process(queued.id);
    let row = await db.manager.findOneByOrFail(BackupRun, { id: queued.id });
    expect(row).toMatchObject({ status: 'queued', errorCode: 'GITHUB_UNAVAILABLE' });
    const commits = remote.commits.size;
    await db.manager.update(BackupRun, { id: queued.id }, { availableAt: new Date(0) });
    await worker.process(queued.id);
    row = await db.manager.findOneByOrFail(BackupRun, { id: queued.id });
    expect(row.status).toBe('succeeded');
    expect(remote.commits.size).toBe(commits);
    expect(remote.published).toHaveLength(1);
  });
  it('fences stale leases and rechecks disconnect before publication', async () => {
    await configure();
    const queued = await run();
    remote.onCommit = async () => {
      await db.manager.update(BackupRun, { id: queued.id }, { leaseToken: randomUUID() });
    };
    await worker.process(queued.id);
    expect(remote.published).toHaveLength(0);
    await db.manager.update(
      BackupRun,
      { id: queued.id },
      { status: 'queued', leaseToken: null, availableAt: new Date(0) },
    );
    remote.onCommit = async () => {
      await http().delete('/api/integrations/github').auth(token, { type: 'bearer' }).expect(204);
    };
    await worker.process(queued.id);
    expect(remote.published).toHaveLength(0);
    expect((await status(queued.id)).body.status).toBe('cancelled');
  });
  it('honors public-repository acknowledgement, source ownership and reserved workflow paths', async () => {
    await connect();
    remote.privateRepository = false;
    await http()
      .put(path())
      .auth(token, { type: 'bearer' })
      .send({ repositoryId: '5000000000', branch: 'typstoria/document' })
      .expect(409);
    await http()
      .put(path())
      .auth(token, { type: 'bearer' })
      .send({ repositoryId: '5000000000', branch: 'main', acknowledgePublicRepository: true })
      .expect(400);
    remote.privateRepository = true;
    remote.refs.set('typstoria/existing', 'a'.repeat(40));
    await http()
      .put(path())
      .auth(token, { type: 'bearer' })
      .send({ repositoryId: '5000000000', branch: 'typstoria/existing' })
      .expect(409);
    const other = await account();
    await http().get(path()).auth(other.token, { type: 'bearer' }).expect(404);
    await http()
      .post(`/api/projects/${project.projectId}/changes`)
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({
        baseRevisionId: project.revisionId,
        operations: [
          { type: 'createFile', path: '.github/workflows/run.yml', content: 'malicious workflow' },
        ],
      })
      .expect(201);
    await http().get(`${path()}/contents`).auth(token, { type: 'bearer' }).expect(409);
  });
  it('applies the same pending-run quota to retries as to new runs', async () => {
    await configure();
    const failed = await run();
    await db.manager.update(BackupRun, { id: failed.id }, { status: 'failed' });
    const pending: number[] = [];
    for (let i = 0; i < 20; i++) {
      await save(`= Revision ${i}`);
      pending.push((await run()).id);
    }
    const response = await http()
      .post(`${path()}/runs/${failed.id}/retry`)
      .auth(token, { type: 'bearer' })
      .expect(429);
    expect(response.body.error.code).toBe('BACKUP_QUOTA');
    expect((await status(failed.id)).body.status).toBe('failed');
    await db.manager.update(BackupRun, { id: pending[0]! }, { status: 'cancelled' });
    await http()
      .post(`${path()}/runs/${failed.id}/retry`)
      .auth(token, { type: 'bearer' })
      .expect(202);
  });
  it('validates exact webhook bytes and deactivates only matching installation connections', async () => {
    await configure();
    const bytes = Buffer.from(JSON.stringify({ action: 'deleted', installation: { id: 100 } }));
    const signature = 'sha256=' + createHmac('sha256', webhookSecret).update(bytes).digest('hex');
    await http()
      .post('/api/integrations/github/webhook')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'installation')
      .set('X-Hub-Signature-256', 'sha256=' + '0'.repeat(64))
      .send(bytes.toString())
      .expect(400);
    await http()
      .post('/api/integrations/github/webhook')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'installation')
      .set('X-Hub-Signature-256', signature)
      .send(bytes.toString())
      .expect(204);
    expect(await db.manager.findOneByOrFail(GithubConnection, { ownerId: owner.id })).toMatchObject(
      { connected: false },
    );
    expect(
      await db.manager.findOneByOrFail(BackupTarget, { projectId: project.projectId }),
    ).toMatchObject({ enabled: false });
  });
  it('does not let a cancelled OAuth flow or a late refresh revive a disconnected account', async () => {
    const state = await start();
    const exchange = jest.spyOn(app.get(GithubApi), 'exchange');
    const original = app.get(GithubApi).exchange.bind(app.get(GithubApi));
    exchange.mockImplementationOnce(async (code) => {
      const tokens = await original(code);
      await app
        .get(GithubConnections)
        .disconnect(
          { userId: owner.id, credentialId: Number(token.split('.')[0]), channel: 'web' },
          'cancel-oauth',
        );
      return tokens;
    });
    await http()
      .post('/api/integrations/github/connect')
      .auth(token, { type: 'bearer' })
      .send({ state: state.state, code: 'cancelled-code', installationId: '100' })
      .expect(400);
    expect(await db.manager.findOneByOrFail(GithubConnection, { ownerId: owner.id })).toMatchObject(
      { connected: false },
    );
    exchange.mockRestore();
    await connect();
    await db.manager.update(GithubConnection, { ownerId: owner.id }, { expiresAt: new Date(0) });
    const refresh = jest.spyOn(app.get(GithubApi), 'refresh');
    const originalRefresh = app.get(GithubApi).refresh.bind(app.get(GithubApi));
    refresh.mockImplementationOnce(async (tokenValue) => {
      const tokens = await originalRefresh(tokenValue);
      await app
        .get(GithubConnections)
        .disconnect(
          { userId: owner.id, credentialId: Number(token.split('.')[0]), channel: 'web' },
          'cancel-refresh',
        );
      return tokens;
    });
    await expect(app.get(GithubConnections).credentials(owner.id)).rejects.toThrow(
      'GITHUB_CONNECTION_CHANGED',
    );
    expect(await db.manager.findOneByOrFail(GithubConnection, { ownerId: owner.id })).toMatchObject(
      { connected: false },
    );
  });
});
