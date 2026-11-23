import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource, In } from 'typeorm';
import { AppModule } from '../../src/app.module';
import { configureApplication } from '../../src/bootstrap/configure-application';
import { AppConfigService } from '../../src/config/app-config.service';
import { SessionService } from '../../src/modules/identity/application/session.service';
import { User } from '../../src/modules/identity/infrastructure/persistence/entities/user.entity';
import { BlobStorage } from '../../src/modules/files/infrastructure/blob-storage';
import { LocalBlobStorage } from '../../src/modules/files/infrastructure/local-blob-storage';
import { GitRepository } from '../../src/modules/history/domain/git-history';
import { LocalGitRepository } from '../../src/modules/history/infrastructure/local-git-repository';
import { GitHistoryWriter } from '../../src/modules/history/application/git-history-writer.service';
import { GitRevisionMapping } from '../../src/modules/history/infrastructure/persistence/entities/git-revision-mapping.entity';
import { TypstRunner, type CompileInput } from '../../src/modules/compilation/domain/compilation';
import { CompileProcessor } from '../../src/modules/compilation/application/compile-processor.service';
import { MaterialVersion } from '../../src/modules/context/material-version.entity';
import { ExtractWorker } from '../../src/modules/context/extract-worker.service';
import { MaterialVersionDto } from '../../src/modules/context/context.dto';
import { AnnotationListDto } from '../../src/modules/annotations/annotation.dto';
import { ProjectCreatedDto } from '../../src/modules/projects/http/projects.dto';
import { ProjectChangesResultDto } from '../../src/modules/projects/http/project-changes.dto';
import { ProposalDto, ProposalValidationDto } from '../../src/modules/proposals/http/proposals.dto';
import { pdfFixture } from '../fixtures/materials';

describe('P6 context materials and annotations', () => {
  let app: INestApplication,
    db: DataSource,
    root: string,
    token: string,
    accounts: number[],
    project: ProjectCreatedDto,
    worker: ExtractWorker;
  const compile = jest.fn<
    Promise<{
      status: 'succeeded';
      errorCode: null;
      diagnostics: [];
      compilerFingerprint: string;
      pdf: Buffer;
    }>,
    [CompileInput]
  >();
  const client = () => request(app.getHttpServer());
  const path = () => `/api/projects/${project.projectId}`;
  const account = async () => {
    const email = `context-${randomUUID()}@example.test`;
    const user = await db.manager.save(User, {
      email,
      normalizedEmail: email,
      emailVerifiedAt: new Date(),
    });
    accounts.push(user.id);
    return { user, token: (await app.get(SessionService).create(user, 'P6 tests')).accessToken };
  };
  const changes = async (
    operations: object[],
    baseRevisionId = project.revisionId,
    key = randomUUID(),
  ) => {
    const result = await client()
      .post(`${path()}/changes`)
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', key)
      .send({ baseRevisionId, operations })
      .expect(201);
    project = { ...project, ...(result.body as ProjectChangesResultDto) };
    return result.body as ProjectChangesResultDto;
  };
  const upload = async (text = 'reference facts', filename = 'notes.txt') =>
    (
      await client()
        .post(`${path()}/material-versions`)
        .auth(token, { type: 'bearer' })
        .attach('file', Buffer.from(text), filename)
        .expect(201)
    ).body as MaterialVersionDto;
  const read = () => client().get(`${path()}/materials`).auth(token, { type: 'bearer' });
  const annotations = async (revisionId?: number) =>
    (
      await client()
        .get(`${path()}/annotations`)
        .auth(token, { type: 'bearer' })
        .query(revisionId ? { revisionId } : {})
        .expect(200)
    ).body as AnnotationListDto;
  const anchor = (start = 6) => ({
    fileId: project.mainFileId,
    start,
    end: start + 5,
    quote: 'hello',
    prefix: 'alpha ',
    suffix: ' omega',
  });
  const createAnnotation = async () => {
    return (
      await client()
        .post(`${path()}/annotations`)
        .auth(token, { type: 'bearer' })
        .send({ revisionId: project.revisionId, anchor: anchor(), body: 'Explain this passage' })
        .expect(201)
    ).body as { id: number; version: number };
  };
  const proposal = async (operations: object[]) =>
    (
      await client()
        .post(`${path()}/proposals`)
        .auth(token, { type: 'bearer' })
        .send({ baseRevisionId: project.revisionId, operations })
        .expect(201)
    ).body as ProposalDto;
  const validate = async (p: ProposalDto) =>
    (
      await client()
        .post(`${path()}/proposals/${p.id}/validate`)
        .auth(token, { type: 'bearer' })
        .send({ expectedProposalVersion: p.version })
        .expect(202)
    ).body as ProposalValidationDto;
  const accept = (p: ProposalDto, v: ProposalValidationDto, key = randomUUID()) =>
    client()
      .post(`${path()}/proposals/${p.id}/accept`)
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', key)
      .send({
        expectedProposalVersion: p.version,
        baseRevisionId: p.baseRevisionId,
        candidateManifestHash: p.candidateManifestHash,
        validationId: v.id,
      });
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'typstoria-context-'));
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(BlobStorage)
      .useValue(new LocalBlobStorage({ blobStoragePath: root } as AppConfigService))
      .overrideProvider(GitRepository)
      .useValue(
        new LocalGitRepository({
          gitStoragePath: join(root, 'history'),
          gitBinaryPath: '/usr/bin/git',
        } as AppConfigService),
      )
      .overrideProvider(TypstRunner)
      .useValue({ compile })
      .compile();
    app = module.createNestApplication({ logger: false, bodyParser: false });
    configureApplication(app);
    await app.init();
    db = app.get(DataSource);
    worker = new ExtractWorker(db, app.get(BlobStorage));
  });
  beforeEach(async () => {
    accounts = [];
    compile.mockReset().mockResolvedValue({
      status: 'succeeded',
      errorCode: null,
      diagnostics: [],
      compilerFingerprint: 'a'.repeat(64),
      pdf: pdfFixture(['document']),
    });
    token = (await account()).token;
    project = (
      await client()
        .post('/api/projects')
        .auth(token, { type: 'bearer' })
        .set('Idempotency-Key', randomUUID())
        .send({ title: 'References' })
        .expect(201)
    ).body as ProjectCreatedDto;
  });
  afterEach(async () => {
    await db.manager.delete(User, { id: In(accounts) });
  });
  afterAll(async () => {
    await app?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });
  it('versions materials through attach/replace/remove/restore, preserves historical bytes and publishes Git', async () => {
    const original = await upload();
    expect(original.status).toBe('pending');
    expect((await read()).body.items).toEqual([]);
    await client()
      .get(`${path()}/materials/${original.versionId}/download`)
      .auth(token, { type: 'bearer' })
      .expect(404);
    await worker.process();
    await changes([{ type: 'attachMaterial', versionId: original.versionId, name: 'Research' }]);
    const attached = project.revisionId;
    const first = await client()
      .get(`${path()}/materials/${original.versionId}`)
      .auth(token, { type: 'bearer' })
      .expect(200);
    expect(first.body).toMatchObject({
      status: 'ready',
      chunks: [{ text: 'reference facts', line: 1 }],
      name: 'Research',
    });
    const newer = await upload('new facts');
    await worker.process();
    await changes([
      { type: 'replaceMaterial', materialId: original.versionId, versionId: newer.versionId },
    ]);
    const diff = await client()
      .get(`${path()}/revisions/${project.revisionId}/diff`)
      .query({ against: attached })
      .auth(token, { type: 'bearer' })
      .expect(200);
    expect(diff.body).toMatchObject({
      files: [],
      materials: [
        {
          materialId: original.versionId,
          change: 'replaced',
          before: { versionId: original.versionId },
          after: { versionId: newer.versionId },
        },
      ],
    });
    const old = await client()
      .get(`${path()}/materials/${original.versionId}/download`)
      .query({ revisionId: attached })
      .auth(token, { type: 'bearer' })
      .expect(200);
    expect(old.body).toEqual(Buffer.from('reference facts'));
    await changes([{ type: 'updateContext', content: 'Keep material refs' }]);
    expect((await read()).body.items[0].versionId).toBe(newer.versionId);
    const restored = await client()
      .post(`${path()}/restore`)
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({ targetRevisionId: attached, expectedCurrentRevisionId: project.revisionId })
      .expect(201);
    project = { ...project, ...restored.body };
    expect((await read()).body.items[0].versionId).toBe(original.versionId);
    await app.get(GitHistoryWriter).process(project.projectId);
    expect(
      (await db.manager.findBy(GitRevisionMapping, { projectId: project.projectId })).every(
        (m) => m.status === 'ready',
      ),
    ).toBe(true);
    await changes([{ type: 'removeMaterial', materialId: original.versionId }]);
    expect((await read()).body.items).toEqual([]);
  });
  it('extracts with provenance, searches with bounded pagination, and recovers worker leases without duplicate claims', async () => {
    const upload1 = await upload('match one\nmatch two\nmatch three');
    await Promise.all([worker.process(), new ExtractWorker(db, app.get(BlobStorage)).process()]);
    expect(
      await db.manager.findOneByOrFail(MaterialVersion, { id: upload1.versionId }),
    ).toMatchObject({ status: 'ready', attempts: 1 });
    await changes([{ type: 'attachMaterial', versionId: upload1.versionId }]);
    const search = await client()
      .post(`${path()}/materials/search`)
      .auth(token, { type: 'bearer' })
      .send({ query: 'match', limit: 1 })
      .expect(201);
    expect(search.body).toMatchObject({
      revisionId: project.revisionId,
      matches: [{ line: 1, text: 'match one', versionId: upload1.versionId }],
      nextCursor: { materialId: upload1.versionId, offset: 1 },
    });
    const next = await client()
      .post(`${path()}/materials/search`)
      .auth(token, { type: 'bearer' })
      .send({
        query: 'match',
        limit: 1,
        revisionId: search.body.revisionId,
        ...search.body.nextCursor,
      })
      .expect(201);
    expect(next.body.matches[0].line).toBe(2);
    const second = await upload('recover');
    await db.manager.update(
      MaterialVersion,
      { id: second.versionId },
      { status: 'running', attempts: 1, leaseToken: randomUUID(), leaseExpiresAt: new Date(0) },
    );
    await worker.process();
    expect(
      await db.manager.findOneByOrFail(MaterialVersion, { id: second.versionId }),
    ).toMatchObject({ status: 'ready', attempts: 2 });
    const lost = await upload('lost');
    await db.manager.update(
      MaterialVersion,
      { id: lost.versionId },
      { status: 'running', attempts: 3, leaseToken: randomUUID(), leaseExpiresAt: new Date(0) },
    );
    await worker.process();
    expect(await db.manager.findOneByOrFail(MaterialVersion, { id: lost.versionId })).toMatchObject(
      { status: 'failed', errorCode: 'WORKER_LOST' },
    );
  });
  it('keeps failed PDF extraction downloadable and does not add material bytes to compilation', async () => {
    const scan = (
      await client()
        .post(`${path()}/material-versions`)
        .auth(token, { type: 'bearer' })
        .attach('file', pdfFixture(['']), 'scan.pdf')
        .expect(201)
    ).body as MaterialVersionDto;
    await worker.process();
    await changes([
      { type: 'attachMaterial', versionId: scan.versionId },
      { type: 'updateText', fileId: project.mainFileId, content: '= Document' },
    ]);
    expect(
      (
        await client()
          .get(`${path()}/material-versions/${scan.versionId}`)
          .auth(token, { type: 'bearer' })
          .expect(200)
      ).body,
    ).toMatchObject({ status: 'failed', errorCode: 'NO_TEXT_LAYER' });
    await client()
      .get(`${path()}/materials/${scan.versionId}/download`)
      .auth(token, { type: 'bearer' })
      .expect(200);
    const job = await client()
      .post(`${path()}/compilations`)
      .auth(token, { type: 'bearer' })
      .send({ revisionId: project.revisionId })
      .expect(202);
    await app.get(CompileProcessor).process(job.body.id as number);
    expect(compile).toHaveBeenCalledTimes(1);
    expect(compile.mock.calls[0]![0].files).toEqual([
      { fileId: project.mainFileId, path: 'main.typ', content: Buffer.from('= Document') },
    ]);
  });
  it('retains annotation anchors through rename, edits, deletion and restore; supports explicit reanchor', async () => {
    await changes([
      { type: 'updateText', fileId: project.mainFileId, content: 'alpha hello omega' },
      { type: 'createFile', path: 'other.typ', content: '= Other' },
    ]);
    const annotatedRevision = project.revisionId;
    const a = await createAnnotation();
    await changes([{ type: 'renameFile', fileId: project.mainFileId, path: 'renamed.typ' }]);
    expect((await annotations()).items[0]!.position).toMatchObject({ state: 'attached', start: 6 });
    await changes([
      { type: 'updateText', fileId: project.mainFileId, content: 'intro alpha hello omega' },
    ]);
    expect((await annotations()).items[0]!.position).toMatchObject({
      state: 'attached',
      start: 12,
    });
    await changes([
      {
        type: 'updateText',
        fileId: project.mainFileId,
        content: 'alpha hello omega alpha hello omega',
      },
    ]);
    expect((await annotations()).items[0]!.position.state).toBe('outdated');
    await client()
      .patch(`${path()}/annotations/${a.id}`)
      .auth(token, { type: 'bearer' })
      .send({ expectedAnnotationVersion: 1, revisionId: project.revisionId, anchor: anchor() })
      .expect(200);
    await client()
      .patch(`${path()}/annotations/${a.id}`)
      .auth(token, { type: 'bearer' })
      .send({ expectedAnnotationVersion: 1, status: 'resolved' })
      .expect(409);
    const main = project.mainFileId;
    await changes([
      { type: 'setEntrypoint', path: 'other.typ' },
      { type: 'deleteFile', fileId: main },
    ]);
    expect((await annotations()).items[0]!.position.state).toBe('orphaned');
    const restored = await client()
      .post(`${path()}/restore`)
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({ targetRevisionId: annotatedRevision, expectedCurrentRevisionId: project.revisionId })
      .expect(201);
    project = { ...project, ...restored.body };
    expect((await annotations()).items[0]!.position).toMatchObject({ state: 'attached', start: 6 });
    await client()
      .delete(`${path()}/annotations/${a.id}`)
      .auth(token, { type: 'bearer' })
      .send({ expectedAnnotationVersion: 2 })
      .expect(204);
    expect((await annotations()).items).toEqual([]);
  });
  it('applies annotation-only proposals once without compilation/revision and rejects stale annotation versions atomically', async () => {
    await changes([
      { type: 'updateText', fileId: project.mainFileId, content: 'alpha hello omega' },
    ]);
    const base = project.revisionId;
    const material = await upload();
    const p = await proposal([
      { type: 'attachMaterial', versionId: material.versionId },
      { type: 'createAnnotation', anchor: anchor(), body: 'MCP suggestion' },
    ]);
    expect((await read()).body.items).toEqual([]);
    expect((await annotations()).items).toEqual([]);
    const diff = await client()
      .get(`${path()}/proposals/${p.id}/diff`)
      .auth(token, { type: 'bearer' })
      .expect(200);
    expect(diff.body.annotationOperations).toEqual([
      { type: 'createAnnotation', anchor: anchor(), body: 'MCP suggestion' },
    ]);
    expect(diff.body.materials[0].change).toBe('added');
    await worker.process();
    const preview = await client()
      .get(`${path()}/proposals/${p.id}/materials/${material.versionId}`)
      .auth(token, { type: 'bearer' })
      .query({ version: 1 })
      .expect(200);
    expect(preview.body).toMatchObject({
      proposalId: p.id,
      candidateVersion: 1,
      baseRevisionId: base,
      status: 'ready',
      chunks: [{ text: 'reference facts' }],
    });
    const previewBytes = await client()
      .get(`${path()}/proposals/${p.id}/materials/${material.versionId}/download`)
      .auth(token, { type: 'bearer' })
      .query({ version: 1 })
      .expect(200);
    expect(previewBytes.body).toEqual(Buffer.from('reference facts'));
    const validation = await validate(p);
    expect(validation.status).toBe('not_required');
    const key = randomUUID();
    const accepted = await accept(p, validation, key).expect(201);
    await accept(p, validation, key).expect(201);
    project = { ...project, ...accepted.body };
    expect((await annotations()).items).toHaveLength(1);
    expect(compile).not.toHaveBeenCalled();
    const a = (await annotations()).items[0]!;
    const resolve = await proposal([
      { type: 'resolveAnnotation', annotationId: a.id, expectedAnnotationVersion: a.version },
    ]);
    const checked = await validate(resolve);
    await client()
      .patch(`${path()}/annotations/${a.id}`)
      .auth(token, { type: 'bearer' })
      .send({ expectedAnnotationVersion: a.version, body: 'Changed during review' })
      .expect(200);
    await accept(resolve, checked).expect(409);
    expect((await annotations()).items[0]!.status).toBe('active');
    expect((await read()).body.revisionId).toBe(project.revisionId);
    const again = await proposal([
      { type: 'resolveAnnotation', annotationId: a.id, expectedAnnotationVersion: a.version + 1 },
    ]);
    const againValidation = await validate(again);
    const result = await accept(again, againValidation).expect(201);
    expect(result.body.revisionId).toBe(project.revisionId);
    expect(result.body.revisionId).not.toBe(base);
    expect((await annotations()).items[0]!.status).toBe('resolved');
  });
  it('makes manual annotation-only batches idempotent and rolls back invalid mixed operations', async () => {
    await changes([
      { type: 'updateText', fileId: project.mainFileId, content: 'alpha hello omega' },
    ]);
    const base = project.revisionId,
      key = randomUUID(),
      ops = [{ type: 'createAnnotation', anchor: anchor(), body: 'One only' }];
    await changes(ops, base, key);
    await changes(ops, base, key);
    expect((await annotations()).items).toHaveLength(1);
    expect(project.revisionId).toBe(base);
    await client()
      .post(`${path()}/changes`)
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({
        baseRevisionId: base,
        operations: [
          { type: 'updateContext', content: 'should roll back' },
          { type: 'createAnnotation', anchor: { ...anchor(), quote: 'wrong' }, body: 'Invalid' },
        ],
      })
      .expect(422);
    const state = await client().get(`${path()}/state`).auth(token, { type: 'bearer' }).expect(200);
    expect(state.body.contextText).toBe('');
    expect(state.body.revision.id).toBe(base);
  });
  it('enforces ownership/project binding, unsafe input validation and extraction quotas', async () => {
    const version = await upload();
    const originalProject = project;
    project = (
      await client()
        .post('/api/projects')
        .auth(token, { type: 'bearer' })
        .set('Idempotency-Key', randomUUID())
        .send({ title: 'Other project' })
        .expect(201)
    ).body as ProjectCreatedDto;
    await client()
      .post(`${path()}/changes`)
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({
        baseRevisionId: project.revisionId,
        operations: [{ type: 'attachMaterial', versionId: version.versionId }],
      })
      .expect(404);
    project = originalProject;
    const other = await account();
    await client()
      .get(`${path()}/material-versions/${version.versionId}`)
      .auth(other.token, { type: 'bearer' })
      .expect(404);
    await client()
      .post(`${path()}/material-versions`)
      .auth(token, { type: 'bearer' })
      .attach('file', Buffer.from('bad'), 'bad.exe')
      .expect(400);
    await client()
      .post(`${path()}/material-versions`)
      .auth(token, { type: 'bearer' })
      .attach('file', Buffer.from([255]), 'bad.txt')
      .expect(400);
    await client()
      .post(`${path()}/material-versions`)
      .auth(token, { type: 'bearer' })
      .attach('file', Buffer.alloc(10 * 1024 * 1024 + 1), 'big.txt')
      .expect(413);
    await client()
      .post(`${path()}/annotations`)
      .auth(token, { type: 'bearer' })
      .send({ revisionId: project.revisionId, anchor: anchor(), body: 'No quote in empty file' })
      .expect(422);
    await client()
      .post(`${path()}/changes`)
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({
        baseRevisionId: project.revisionId,
        operations: [{ type: 'attachMaterial', versionId: version.versionId, name: null }],
      })
      .expect(400);
    await db.manager.update(
      MaterialVersion,
      { id: version.versionId },
      { sizeBytes: 256 * 1024 * 1024 },
    );
    await client()
      .post(`${path()}/material-versions`)
      .auth(token, { type: 'bearer' })
      .attach('file', Buffer.from('over quota'), 'new.txt')
      .expect(429);
  });
});
