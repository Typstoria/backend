import { AppConfigService } from '../../src/config/app-config.service';
import { realTypstRunner } from '../fixtures/typst-runner';
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, type ThrottlerStorageService } from '@nestjs/throttler';
import request from 'supertest';
import { DataSource, In } from 'typeorm';
import { AppModule } from '../../src/app.module';
import { configureApplication } from '../../src/bootstrap/configure-application';
import { User } from '../../src/modules/identity/infrastructure/persistence/entities/user.entity';
import { SessionService } from '../../src/modules/identity/application/session.service';
import { BlobStorage } from '../../src/modules/files/infrastructure/blob-storage';
import { LocalBlobStorage } from '../../src/modules/files/infrastructure/local-blob-storage';
import { Blob } from '../../src/modules/files/infrastructure/persistence/entities/blob.entity';
import { CompileProcessor } from '../../src/modules/compilation/application/compile-processor.service';
import { TypstRunner, type CompileResult } from '../../src/modules/compilation/domain/compilation';
import { ProjectCreatedDto, ProjectStateDto } from '../../src/modules/projects/http/projects.dto';
import { Project } from '../../src/modules/projects/infrastructure/persistence/entities/project.entity';
import { MaterialVersion } from '../../src/modules/context/material-version.entity';
import { TemplateDto, CreatedTemplateShareDto } from '../../src/modules/templates/templates.dto';
import { TemplateShare } from '../../src/modules/templates/template-share.entity';
import { TemplateVersion } from '../../src/modules/templates/template-version.entity';
import { AuditEvent } from '../../src/modules/audit/infrastructure/persistence/entities/audit-event.entity';
import { contentHash, importBundle } from '../../src/modules/transfer/bundle';
import { zipFixture, pdfFixture } from '../fixtures/materials';
import { pngResource } from '../fixtures/resources';

describe('P7 templates, shares and ZIP transfer', () => {
  let app: INestApplication,
    db: DataSource,
    root: string,
    accounts: number[],
    token: string,
    owner: User,
    project: ProjectCreatedDto;
  const compile = jest.fn<Promise<CompileResult>, Parameters<TypstRunner['compile']>>();
  const client = () => request(app.getHttpServer());
  const projectPath = () => `/api/projects/${project.projectId}`;
  const account = async () => {
    const email = `transfer-${randomUUID()}@example.test`;
    const user = await db.manager.save(User, {
      email,
      normalizedEmail: email,
      emailVerifiedAt: new Date(),
    });
    accounts.push(user.id);
    return { user, token: (await app.get(SessionService).create(user, 'P7 tests')).accessToken };
  };
  const state = async (id = project.projectId, bearer = token) =>
    (await client().get(`/api/projects/${id}/state`).auth(bearer, { type: 'bearer' }).expect(200))
      .body as ProjectStateDto;
  const save = async (operations: object[]) => {
    const result = await client()
      .post(`${projectPath()}/changes`)
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({ baseRevisionId: project.revisionId, operations })
      .expect(201);
    project = { ...project, ...result.body };
    return result;
  };
  const template = async (includeContext = false, revisionId = project.revisionId) =>
    (
      await client()
        .post(`${projectPath()}/template-versions`)
        .auth(token, { type: 'bearer' })
        .send({
          title: 'Frozen document',
          description: 'Reusable example',
          revisionId,
          includeContext,
        })
        .expect(201)
    ).body as TemplateDto;
  const share = async (id: number) =>
    (
      await client()
        .post(`/api/templates/${id}/shares`)
        .auth(token, { type: 'bearer' })
        .send({})
        .expect(201)
    ).body as CreatedTemplateShareDto;
  const copy = (id: number, bearer = token, key = randomUUID()) =>
    client()
      .post(`/api/templates/${id}/copy`)
      .auth(bearer, { type: 'bearer' })
      .set('Idempotency-Key', key)
      .send({});
  const zipBytes = async (call: request.Test) => {
    const r = await call
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200)
      .expect('Content-Type', /application\/zip/);
    return r.body as Buffer;
  };
  const exported = (profile = 'document') =>
    zipBytes(
      client().get(`${projectPath()}/export`).auth(token, { type: 'bearer' }).query({ profile }),
    );
  const importRequest = (archive: Buffer, key = randomUUID(), entrypoint?: string) => {
    const call = client()
      .post('/api/projects/import')
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', key)
      .field('title', 'Imported project');
    if (entrypoint) call.field('entrypoint', entrypoint);
    return call.attach('file', archive, 'project.zip');
  };
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'typstoria-transfer-'));
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(BlobStorage)
      .useValue(new LocalBlobStorage({ blobStoragePath: root } as AppConfigService))
      .overrideProvider(TypstRunner)
      .useValue({ compile })
      .compile();
    app = module.createNestApplication({ logger: false, bodyParser: false });
    configureApplication(app);
    await app.init();
    db = app.get(DataSource);
  });
  beforeEach(async () => {
    app.get<ThrottlerStorageService>(ThrottlerStorage).onApplicationShutdown();
    accounts = [];
    compile.mockReset().mockResolvedValue({
      status: 'succeeded',
      errorCode: null,
      diagnostics: [],
      compilerFingerprint: 'a'.repeat(64),
      pdf: pdfFixture(['copied document']),
    });
    const who = await account();
    token = who.token;
    owner = who.user;
    project = (
      await client()
        .post('/api/projects')
        .auth(token, { type: 'bearer' })
        .set('Idempotency-Key', randomUUID())
        .send({ title: 'Source document' })
        .expect(201)
    ).body as ProjectCreatedDto;
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await db.manager.delete(User, { id: In(accounts) });
  });
  afterAll(async () => {
    await app?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });
  it('lists public system fixtures, copies revision 1 idempotently and compiles every template', async () => {
    const list = await client().get('/api/templates/system').expect(200);
    expect(list.body).toContainEqual(
      expect.objectContaining({ key: 'bug-report', title: 'Баг-репорт' }),
    );
    if (process.env.TEST_TYPST_BINARY_PATH) {
      const runner = realTypstRunner(join(root, 'sandbox'));
      compile.mockImplementation((input, signal) => runner.compile(input, signal));
    }
    for (const fixture of list.body as { key: string }[]) {
      await client().get(`/api/templates/system/${fixture.key}`).expect(200);
      const key = randomUUID();
      const result = await client()
        .post(`/api/templates/system/${fixture.key}/copy`)
        .auth(token, { type: 'bearer' })
        .set('Idempotency-Key', key)
        .send({ title: 'My template' })
        .expect(201);
      const copied = result.body as ProjectCreatedDto;
      expect(copied.revisionNumber).toBe(1);
      const replay = await client()
        .post(`/api/templates/system/${fixture.key}/copy`)
        .auth(token, { type: 'bearer' })
        .set('Idempotency-Key', key)
        .send({ title: 'My template' })
        .expect(201);
      expect(replay.body).toEqual(copied);
      const job = await client()
        .post(`/api/projects/${copied.projectId}/compilations`)
        .auth(token, { type: 'bearer' })
        .send({ revisionId: copied.revisionId })
        .expect(202);
      await app.get(CompileProcessor).process(job.body.id as number);
      const checked = await client()
        .get(`/api/projects/${copied.projectId}/compilations/${job.body.id}`)
        .auth(token, { type: 'bearer' })
        .expect(200);
      expect(checked.body.status).toBe('succeeded');
    }
    await client().get('/api/templates/system/unknown').expect(404);
    await client()
      .post('/api/templates/system/blank/copy')
      .set('Idempotency-Key', randomUUID())
      .send({})
      .expect(401);
  });
  it('freezes the selected revision, excludes private context by default and survives source deletion', async () => {
    await save([
      { type: 'updateText', fileId: project.mainFileId, content: '= Frozen content' },
      { type: 'updateContext', content: 'secret context' },
      { type: 'createDirectory', path: 'empty/nested' },
    ]);
    const frozenRevision = project.revisionId;
    await client()
      .post(`${projectPath()}/annotations`)
      .auth(token, { type: 'bearer' })
      .send({
        revisionId: project.revisionId,
        anchor: { fileId: project.mainFileId, start: 2, end: 8, quote: 'Frozen' },
        body: 'private annotation',
      })
      .expect(201);
    const material = await client()
      .post(`${projectPath()}/material-versions`)
      .auth(token, { type: 'bearer' })
      .attach('file', Buffer.from('private facts'), 'notes.txt')
      .expect(201);
    await save([{ type: 'attachMaterial', versionId: material.body.versionId }]);
    const t = await template(false, frozenRevision);
    await save([{ type: 'updateText', fileId: project.mainFileId, content: '= New original' }]);
    const preview = await client()
      .get(`/api/templates/${t.id}`)
      .auth(token, { type: 'bearer' })
      .expect(200);
    expect(preview.body).toMatchObject({ contextText: '', materials: [], includeContext: false });
    expect(JSON.stringify(preview.body)).not.toContain('projectId');
    const result = await copy(t.id).expect(201);
    const copied = result.body as ProjectCreatedDto;
    expect((await state(copied.projectId)).directories).toEqual(['empty/nested']);
    expect(copied.revisionNumber).toBe(1);
    expect(copied.mainFileId).not.toBe(project.mainFileId);
    const file = await client()
      .get(`/api/projects/${copied.projectId}/files/${copied.mainFileId}`)
      .auth(token, { type: 'bearer' })
      .expect(200);
    expect(file.body.content).toBe('= Frozen content');
    expect(
      (
        await client()
          .get(`/api/projects/${copied.projectId}/annotations`)
          .auth(token, { type: 'bearer' })
          .expect(200)
      ).body.items,
    ).toEqual([]);
    await client().delete(projectPath()).auth(token, { type: 'bearer' }).expect(204);
    await db.manager.delete(Project, { id: project.projectId });
    await client().get(`/api/templates/${t.id}`).auth(token, { type: 'bearer' }).expect(200);
    await copy(t.id).expect(201);
    const other = await account();
    await client().get(`/api/templates/${t.id}`).auth(other.token, { type: 'bearer' }).expect(404);
    await copy(t.id, other.token).expect(404);
  });
  it('restores attached, outdated and orphaned comments from a project ZIP and an opted-in template', async () => {
    await save([
      { type: 'updateText', fileId: project.mainFileId, content: '= Fixed words' },
      { type: 'createFile', path: 'old.typ', content: '= Deleted' },
      { type: 'updateContext', content: 'Editor context' },
    ]);
    const old = (await state()).tree.find((file) => file.path === 'old.typ')!;
    const note = async (fileId: number, quote: string, body: string, start = 2) =>
      client()
        .post(`${projectPath()}/annotations`)
        .auth(token, { type: 'bearer' })
        .send({
          revisionId: project.revisionId,
          anchor: { fileId, start, end: start + quote.length, quote },
          body,
        })
        .expect(201);
    const fixed = await note(project.mainFileId, 'Fixed', 'Resolved note');
    await note(project.mainFileId, 'words', 'Outdated note', 8);
    await note(old.fileId, 'Deleted', 'Orphaned note');
    await client()
      .patch(`${projectPath()}/annotations/${fixed.body.id}`)
      .auth(token, { type: 'bearer' })
      .send({ expectedAnnotationVersion: 1, status: 'resolved' })
      .expect(200);
    await save([
      { type: 'updateText', fileId: project.mainFileId, content: '= Still Fixed' },
      { type: 'renameFile', fileId: project.mainFileId, path: 'new.typ' },
      { type: 'deleteFile', fileId: old.fileId },
    ]);
    await save([{ type: 'createFile', path: 'old.typ', content: '= Deleted' }]);

    const exportNotes = (projectId: number, profile: string) =>
      zipBytes(
        client()
          .get(`/api/projects/${projectId}/export`)
          .auth(token, { type: 'bearer' })
          .query({ profile, includeAnnotations: true }),
      );
    const plain = await importBundle(await exported('project'));
    expect(plain.annotations).toBeUndefined();
    const archive = await exportNotes(project.projectId, 'project');
    const portable = await importBundle(archive);
    expect(portable.annotations).toMatchObject([
      { path: 'new.typ', orphaned: false, status: 'resolved' },
      { path: 'new.typ', orphaned: false, status: 'active' },
      { path: 'old.typ', orphaned: true },
    ]);
    const imported = (await importRequest(archive).expect(201)).body as ProjectCreatedDto;
    const list = async (id: number) =>
      (
        await client()
          .get(`/api/projects/${id}/annotations`)
          .auth(token, { type: 'bearer' })
          .expect(200)
      ).body.items;
    expect(await list(imported.projectId)).toMatchObject([
      { body: 'Orphaned note', position: { state: 'orphaned' } },
      { body: 'Outdated note', position: { state: 'outdated' } },
      {
        body: 'Resolved note',
        status: 'resolved',
        fileId: imported.mainFileId,
        position: { state: 'attached', start: 8 },
      },
    ]);
    expect((await state(imported.projectId)).contextText).toBe('Editor context');
    expect(
      (await importBundle(await exportNotes(imported.projectId, 'project'))).annotations,
    ).toEqual(portable.annotations);

    const annotatedTemplate = await client()
      .post(`${projectPath()}/template-versions`)
      .auth(token, { type: 'bearer' })
      .send({
        title: 'Annotated template',
        revisionId: project.revisionId,
        includeAnnotations: true,
      })
      .expect(201);
    const preview = await client()
      .get(`/api/templates/${annotatedTemplate.body.id}`)
      .auth(token, { type: 'bearer' })
      .expect(200);
    expect(preview.body).toMatchObject({ annotationCount: 3, contextText: '' });
    const templateArchive = await zipBytes(
      client()
        .get(`/api/templates/${annotatedTemplate.body.id}/download`)
        .auth(token, { type: 'bearer' }),
    );
    expect((await importBundle(templateArchive)).annotations).toEqual(portable.annotations);
    const cover = await zipBytes(
      client()
        .get(`/api/templates/${annotatedTemplate.body.id}/cover-source`)
        .auth(token, { type: 'bearer' }),
    );
    expect((await importBundle(cover)).annotations).toBeUndefined();
    const copied = await copy(annotatedTemplate.body.id).expect(201);
    expect(await list(copied.body.projectId)).toHaveLength(3);
  });
  it('copies explicitly included materials into the recipient tenant with new IDs and no original access', async () => {
    await save([
      { type: 'updateText', fileId: project.mainFileId, content: '= Shared content' },
      { type: 'updateContext', content: 'context allowed for sharing' },
    ]);
    const staged = await client()
      .post(`${projectPath()}/material-versions`)
      .auth(token, { type: 'bearer' })
      .attach('file', Buffer.from('shared facts'), 'facts.txt')
      .expect(201);
    await save([{ type: 'attachMaterial', versionId: staged.body.versionId }]);
    const t = await template(true),
      link = await share(t.id),
      recipient = await account();
    const preview = await client()
      .get('/api/template-shares/preview')
      .set('X-Template-Share', link.token)
      .expect(200)
      .expect('Cache-Control', /no-store/);
    expect(preview.body).toMatchObject({
      contextText: 'context allowed for sharing',
      materials: [{ name: 'facts.txt' }],
    });
    const result = await client()
      .post('/api/template-shares/copy')
      .auth(recipient.token, { type: 'bearer' })
      .set('X-Template-Share', link.token)
      .set('Idempotency-Key', randomUUID())
      .send({})
      .expect(201);
    const copied = result.body as ProjectCreatedDto;
    const copiedState = await state(copied.projectId, recipient.token);
    expect(copiedState.contextText).toBe('context allowed for sharing');
    expect(copiedState.materials).toHaveLength(1);
    const newVersion = copiedState.materials[0]!.versionId;
    expect(newVersion).not.toBe(staged.body.versionId);
    const versions = await db.manager.findBy(MaterialVersion, {
      id: In([newVersion, staged.body.versionId as number]),
    });
    expect(new Set(versions.map((v) => v.ownerId))).toEqual(new Set([owner.id, recipient.user.id]));
    expect(new Set(versions.map((v) => v.blobId)).size).toBe(2);
    await client().get(projectPath()).auth(recipient.token, { type: 'bearer' }).expect(404);
    await client()
      .get(`/api/projects/${copied.projectId}/materials/${staged.body.versionId}`)
      .auth(recipient.token, { type: 'bearer' })
      .expect(404);
    await client()
      .get(`/api/projects/${copied.projectId}/materials/${newVersion}/download`)
      .auth(recipient.token, { type: 'bearer' })
      .expect(200);
  });
  it('provides document-only cover sources and applies the same ownership and share access', async () => {
    await save([
      { type: 'updateText', fileId: project.mainFileId, content: '= Cover document' },
      { type: 'updateContext', content: 'private context' },
    ]);
    const material = await client()
      .post(`${projectPath()}/material-versions`)
      .auth(token, { type: 'bearer' })
      .attach('file', Buffer.from('private material'), 'notes.txt')
      .expect(201);
    await save([{ type: 'attachMaterial', versionId: material.body.versionId }]);
    const frozen = await template(true);
    const link = await share(frozen.id);
    const recipient = await account();
    const ownedPath = `/api/templates/${frozen.id}/cover-source`;
    const sharedPath = '/api/template-shares/cover-source';

    const system = await importBundle(
      await zipBytes(client().get('/api/templates/system/article/cover-source')),
    );
    expect(system.entrypoint).toBe('main.typ');
    expect(system.files.map((file) => file.path)).toContain('sections/introduction.typ');
    const owned = await importBundle(
      await zipBytes(client().get(ownedPath).auth(token, { type: 'bearer' })),
    );
    const shared = await importBundle(
      await zipBytes(client().get(sharedPath).set('X-Template-Share', link.token)),
    );
    expect(owned.contextText).toBe('');
    expect(owned.materials).toEqual([]);
    expect(owned.files[0]?.bytes.toString()).toBe('= Cover document');
    expect(shared).toEqual(owned);
    await client().get(ownedPath).auth(recipient.token, { type: 'bearer' }).expect(404);
    await client()
      .delete(`/api/templates/${frozen.id}/shares/${link.id}`)
      .auth(token, { type: 'bearer' })
      .expect(204);
    await client().get(sharedPath).set('X-Template-Share', link.token).expect(404);
  });
  it('stores only share hashes, fences revocation, and preserves completed independent copies', async () => {
    await save([
      { type: 'updateText', fileId: project.mainFileId, content: '= Public fixed template' },
    ]);
    const t = await template(),
      link = await share(t.id),
      recipient = await account();
    expect(link.shareUrl).toContain('#' + link.token);
    const row = await db
      .getRepository(TemplateShare)
      .createQueryBuilder('share')
      .addSelect('share.secretHash')
      .where('share.id=:id', { id: link.id })
      .getOneOrFail();
    expect(row.secretHash).toBe(contentHash(Buffer.from(link.token)));
    const listed = await client()
      .get(`/api/templates/${t.id}/shares`)
      .auth(token, { type: 'bearer' })
      .expect(200);
    expect(JSON.stringify(listed.body)).not.toContain(link.token);
    await client()
      .get('/api/template-shares/file')
      .query({ path: 'main.typ' })
      .set('X-Template-Share', link.token)
      .expect(200);
    await client()
      .post('/api/template-shares/copy')
      .set('X-Template-Share', link.token)
      .set('Idempotency-Key', randomUUID())
      .send({})
      .expect(401);
    const key = randomUUID();
    const call = () =>
      client()
        .post('/api/template-shares/copy')
        .auth(recipient.token, { type: 'bearer' })
        .set('X-Template-Share', link.token)
        .set('Idempotency-Key', key)
        .send({});
    const [a, b] = await Promise.all([call().expect(201), call().expect(201)]);
    expect(a.body).toEqual(b.body);
    await client()
      .delete(`/api/templates/${t.id}/shares/${link.id}`)
      .auth(recipient.token, { type: 'bearer' })
      .expect(404);
    await client()
      .delete(`/api/templates/${t.id}/shares/${link.id}`)
      .auth(token, { type: 'bearer' })
      .expect(204);
    await client()
      .delete(`/api/templates/${t.id}/shares/${link.id}`)
      .auth(token, { type: 'bearer' })
      .expect(204);
    await client()
      .get('/api/template-shares/preview')
      .set('X-Template-Share', link.token)
      .expect(404);
    await call().expect(404);
    await state(a.body.projectId as number, recipient.token);
    const expiring = await share(t.id);
    await db.manager.update(TemplateShare, { id: expiring.id }, { expiresAt: new Date(0) });
    await client()
      .get('/api/template-shares/download')
      .set('X-Template-Share', expiring.token)
      .expect(404);
    await client()
      .get('/api/template-shares/preview')
      .set('X-Template-Share', 'x'.repeat(43))
      .expect(404);
    const live = await share(t.id);
    await client().delete(`/api/templates/${t.id}`).auth(token, { type: 'bearer' }).expect(204);
    await client()
      .get('/api/template-shares/preview')
      .set('X-Template-Share', live.token)
      .expect(404);
    await state(a.body.projectId as number, recipient.token);
  });
  it('round-trips source/resources/context via ZIP profiles and handles lost-response retries', async () => {
    const upload = await client()
      .post(`${projectPath()}/uploads`)
      .auth(token, { type: 'bearer' })
      .attach('file', pngResource, 'photo.png')
      .expect(201);
    const material = await client()
      .post(`${projectPath()}/material-versions`)
      .auth(token, { type: 'bearer' })
      .attach('file', Buffer.from('research'), 'research.txt')
      .expect(201);
    await save([
      {
        type: 'updateText',
        fileId: project.mainFileId,
        content: '= Exported\n#image("assets/photo.png")',
      },
      { type: 'attachFile', uploadId: upload.body.uploadId, path: 'assets/photo.png' },
      { type: 'updateContext', content: 'source context' },
      { type: 'attachMaterial', versionId: material.body.versionId },
    ]);
    for (const profile of ['document', 'project']) {
      const archive = await exported(profile);
      expect((await importBundle(archive)).materials.length).toBe(profile === 'project' ? 1 : 0);
      const key = randomUUID();
      const result = await importRequest(archive, key).expect(201);
      const replay = await importRequest(archive, key).expect(201);
      expect(replay.body).toEqual(result.body);
      expect(result.body.revisionNumber).toBe(1);
      const copied = await state(result.body.projectId as number);
      expect(copied.contextText).toBe(profile === 'project' ? 'source context' : '');
      expect(copied.tree.map((f) => f.path).sort()).toEqual(['assets/photo.png', 'main.typ']);
      expect(copied.tree.map((f) => f.sha256).sort()).toEqual(
        (await state()).tree.map((f) => f.sha256).sort(),
      );
      const otherArchive = zipFixture({ 'main.typ': 'different' });
      await importRequest(otherArchive, key).expect(409);
    }
  });
  it('requires explicit entrypoint without a manifest and publishes no partial project on invalid input or storage failure', async () => {
    const before = await db.manager.countBy(Project, { ownerId: owner.id });
    const archive = zipFixture({ 'main.typ': '= Main', 'other.typ': '= Other' });
    const missing = await importRequest(archive).expect(422);
    expect(missing.body.error.code).toBe('ENTRYPOINT_REQUIRED');
    expect(await db.manager.countBy(Project, { ownerId: owner.id })).toBe(before);
    const chosen = await importRequest(archive, randomUUID(), 'other.typ').expect(201);
    const picked = await state(chosen.body.projectId as number);
    expect(picked.tree.find((f) => f.fileId === picked.mainFileId)!.path).toBe('other.typ');
    const malicious = zipFixture({ 'main.typ': '= Good', '../escape': 'bad' });
    await importRequest(malicious).expect(400);
    const count = await db.manager.countBy(Project, { ownerId: owner.id });
    jest.spyOn(app.get(BlobStorage), 'put').mockRejectedValueOnce(new Error('storage offline'));
    await importRequest(zipFixture({ 'main.typ': '= New' })).expect(500);
    expect(await db.manager.countBy(Project, { ownerId: owner.id })).toBe(count);
  });
  it('rechecks share revocation after staging and rolls back the entire copy', async () => {
    const t = await template(),
      link = await share(t.id),
      recipient = await account();
    const storage = app.get(BlobStorage),
      put = storage.put.bind(storage);
    let revoked = false;
    jest.spyOn(storage, 'put').mockImplementation(async (ownerId, bytes) => {
      const result = await put(ownerId, bytes);
      if (ownerId === recipient.user.id && !revoked) {
        revoked = true;
        await client()
          .delete(`/api/templates/${t.id}/shares/${link.id}`)
          .auth(token, { type: 'bearer' })
          .expect(204);
      }
      return result;
    });
    await client()
      .post('/api/template-shares/copy')
      .auth(recipient.token, { type: 'bearer' })
      .set('X-Template-Share', link.token)
      .set('Idempotency-Key', randomUUID())
      .send({})
      .expect(404);
    expect(await db.manager.countBy(Project, { ownerId: recipient.user.id })).toBe(0);
  });
  it('enforces quotas, input validation, and removes template/share/audit records when the owner is deleted', async () => {
    await client()
      .post(`${projectPath()}/template-versions`)
      .auth(token, { type: 'bearer' })
      .send({ title: 'invalid', revisionId: project.revisionId, includeContext: null })
      .expect(400);
    const t = await template(),
      link = await share(t.id);
    await client()
      .post(`/api/templates/${t.id}/shares`)
      .auth(token, { type: 'bearer' })
      .send({ expiresInDays: 0 })
      .expect(400);
    const ownerBlobs = await db.manager.findBy(Blob, { ownerId: owner.id });
    const templateRow = await db.manager.findOneByOrFail(TemplateVersion, { id: t.id });
    await db.manager.update(
      Blob,
      { id: templateRow.archiveBlobId },
      { sizeBytes: 256 * 1024 * 1024 },
    );
    await client()
      .post(`${projectPath()}/template-versions`)
      .auth(token, { type: 'bearer' })
      .send({ title: 'over quota', revisionId: project.revisionId })
      .expect(429);
    expect(ownerBlobs.length).toBeGreaterThan(0);
    expect(await db.manager.countBy(AuditEvent, { actorId: owner.id })).toBeGreaterThan(0);
    await db.manager.delete(User, { id: owner.id });
    expect(await db.manager.countBy(TemplateVersion, { ownerId: owner.id })).toBe(0);
    expect(await db.manager.countBy(AuditEvent, { actorId: owner.id })).toBe(0);
    await client()
      .get('/api/template-shares/preview')
      .set('X-Template-Share', link.token)
      .expect(404);
  });
});
