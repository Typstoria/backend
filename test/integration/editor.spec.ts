import { sealCatalog } from '../../src/modules/compilation/infrastructure/typst-catalog';
import { validateEnvironment } from '../../src/config/environment';
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource, In } from 'typeorm';
import { WebSocket } from 'ws';
import { AppModule } from '../../src/app.module';
import { configureApplication } from '../../src/bootstrap/configure-application';
import { AppConfigService } from '../../src/config/app-config.service';
import { BlobStorage } from '../../src/modules/files/infrastructure/blob-storage';
import { LocalBlobStorage } from '../../src/modules/files/infrastructure/local-blob-storage';
import { SessionService } from '../../src/modules/identity/application/session.service';
import { User } from '../../src/modules/identity/infrastructure/persistence/entities/user.entity';
import { ProjectCreatedDto } from '../../src/modules/projects/http/projects.dto';
import { EditorSessionDto } from '../../src/modules/editor/editor.dto';
import { EditorService } from '../../src/modules/editor/editor.service';
import { Tinymist, type LspMessage } from '../../src/modules/editor/tinymist';
import { CompileProcessor } from '../../src/modules/compilation/application/compile-processor.service';
import { TypstRunner, type CompileResult } from '../../src/modules/compilation/domain/compilation';
import { CompileJob } from '../../src/modules/compilation/infrastructure/persistence/entities/compile-job.entity';
import { ProjectRevision } from '../../src/modules/revisions/infrastructure/persistence/entities/project-revision.entity';
import { pdfFixture } from '../fixtures/materials';

class LanguageServer {
  onNotification?: (message: LspMessage) => void;
  onExit?: () => void;
  documents = new Map<string, string>();
  request = jest.fn(async (method: string): Promise<unknown> =>
    method === 'textDocument/documentSymbol'
      ? [
          {
            name: 'Saved heading',
            kind: 3,
            range: { start: { line: 0, character: 2 }, end: { line: 0, character: 7 } },
          },
        ]
      : [],
  );
  notify = jest.fn((method: string, params: unknown) => {
    const data = params as {
      textDocument: { uri: string; text?: string };
      contentChanges?: { text: string }[];
    };
    if (method === 'textDocument/didOpen')
      this.documents.set(data.textDocument.uri, data.textDocument.text!);
    if (method === 'textDocument/didChange')
      this.documents.set(data.textDocument.uri, data.contentChanges![0]!.text);
  });
  close = jest.fn();
}

describe('P8 editor workspace and preview', () => {
  let app: INestApplication,
    db: DataSource,
    root: string,
    origin: string,
    token: string,
    owner: User,
    project: ProjectCreatedDto,
    accounts: number[],
    sessions: string[],
    sockets: WebSocket[];
  const engines: LanguageServer[] = [];
  const compile = jest.fn<Promise<CompileResult>, Parameters<TypstRunner['compile']>>();
  const http = () => request(app.getHttpServer());
  const account = async () => {
    const email = `editor-${randomUUID()}@example.test`;
    const user = await db.manager.save(User, {
      email,
      normalizedEmail: email,
      emailVerifiedAt: new Date(),
    });
    accounts.push(user.id);
    return {
      user,
      token: (await app.get(SessionService).create(user, 'Editor tests')).accessToken,
    };
  };
  const create = async (bearer = token): Promise<EditorSessionDto> => {
    const response = await http()
      .post(`/api/projects/${project.projectId}/editor-sessions`)
      .auth(bearer, { type: 'bearer' })
      .send({ revisionId: project.revisionId })
      .expect(201);
    sessions.push(response.body.id as string);
    return response.body as EditorSessionDto;
  };
  const patch = (session: EditorSessionDto, content: string, expected = 1, bearer = token) =>
    http()
      .patch(`/api/editor-sessions/${session.id}/files/${project.mainFileId}`)
      .auth(bearer, { type: 'bearer' })
      .send({ expectedDocumentVersion: expected, content });
  const query = (session: EditorSessionDto, method = 'outline', version = 1, extra = {}) =>
    http()
      .post(`/api/editor-sessions/${session.id}/query`)
      .auth(token, { type: 'bearer' })
      .send({ fileId: project.mainFileId, method, documentVersion: version, ...extra });
  const connect = (session: EditorSessionDto, extra: { origin?: string; ticket?: string } = {}) =>
    new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(
        origin.replace('http:', 'ws:') + session.webSocketPath,
        ['typstoria.editor.v1', 'ticket.' + (extra.ticket ?? session.ticket)],
        { origin: extra.origin ?? 'http://localhost:5173' },
      );
      sockets.push(ws);
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
    });
  const rpc = (ws: WebSocket, method: string, params: object = {}) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        ws.off('message', read);
        reject(new Error('No RPC response'));
      }, 5000);
      const read = (bytes: Buffer) => {
        const message = JSON.parse(bytes.toString()) as Record<string, unknown>;
        if (message.id === id) {
          clearTimeout(timer);
          ws.off('message', read);
          resolve(message);
        }
      };
      ws.on('message', read);
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'typstoria-editor-'));
    const catalog = join(root, 'catalog'),
      pkg = join(catalog, 'packages', 'preview', 'editor-catalog', '0.1.0');
    await mkdir(pkg, { recursive: true });
    await writeFile(
      join(pkg, 'typst.toml'),
      '[package]\nname = "editor-catalog"\nversion = "0.1.0"\nentrypoint = "lib.typ"\nauthors = ["Tests"]\nlicense = "MIT"\ndescription = "Editor fixture"\n',
    );
    await writeFile(join(pkg, 'lib.typ'), '#let greeting = [Catalog greeting]');
    await sealCatalog(catalog);

    process.env.EDITOR_WORK_PATH = join(root, 'work');
    process.env.TINYMIST_BINARY_PATH =
      process.env.TEST_TINYMIST_BINARY_PATH ?? '/usr/local/bin/tinymist';
    process.env.TINYMIST_RUNNER = process.env.TEST_TINYMIST_DOCKER_IMAGE ? 'docker' : 'linux';
    if (process.env.TEST_TINYMIST_DOCKER_IMAGE)
      process.env.TINYMIST_DOCKER_IMAGE = process.env.TEST_TINYMIST_DOCKER_IMAGE;
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AppConfigService)
      .useValue(
        new AppConfigService(validateEnvironment({ ...process.env, TYPST_CATALOG_PATH: catalog })),
      )
      .overrideProvider(BlobStorage)
      .useValue(new LocalBlobStorage({ blobStoragePath: join(root, 'blobs') } as AppConfigService))
      .overrideProvider(TypstRunner)
      .useValue({ compile })
      .compile();
    app = module.createNestApplication({ logger: false, bodyParser: false });
    configureApplication(app);
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as { port: number };
    origin = `http://127.0.0.1:${address.port}`;
    db = app.get(DataSource);
  });
  beforeEach(async () => {
    accounts = [];
    sessions = [];
    sockets = [];
    engines.length = 0;
    compile.mockReset().mockResolvedValue({
      status: 'succeeded',
      errorCode: null,
      compilerFingerprint: 'a'.repeat(64),
      diagnostics: [],
      pdf: pdfFixture(['unsaved preview']),
    });
    jest.spyOn(Tinymist, 'start').mockImplementation(async () => {
      const engine = new LanguageServer();
      engines.push(engine);
      return engine as unknown as Tinymist;
    });
    const who = await account();
    token = who.token;
    owner = who.user;
    project = (
      await http()
        .post('/api/projects')
        .auth(token, { type: 'bearer' })
        .set('Idempotency-Key', randomUUID())
        .send({ title: 'Editor source' })
        .expect(201)
    ).body as ProjectCreatedDto;
    const saved = await http()
      .post(`/api/projects/${project.projectId}/changes`)
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({
        baseRevisionId: project.revisionId,
        operations: [
          {
            type: 'updateText',
            fileId: project.mainFileId,
            content: '= Saved heading\n#let value=42\n#value',
          },
          { type: 'updateContext', content: 'private context' },
        ],
      })
      .expect(201);
    project = { ...project, ...saved.body };
  });
  afterEach(async () => {
    for (const ws of sockets) ws.terminate();
    for (const id of sessions)
      await app
        .get(EditorService)
        .remove({ userId: owner.id, channel: 'web', credentialId: Number(token.split('.')[0]) }, id)
        .catch(() => undefined);
    jest.restoreAllMocks();
    await db.manager.delete(User, { id: In(accounts) });
  });
  afterAll(async () => {
    await app?.close();
    if (root) await rm(root, { recursive: true, force: true });
    delete process.env.EDITOR_WORK_PATH;
    delete process.env.TINYMIST_BINARY_PATH;
    delete process.env.TINYMIST_RUNNER;
    delete process.env.TINYMIST_DOCKER_IMAGE;
  });
  it('exposes only the availability flag to verified web sessions', async () => {
    const availability = jest.spyOn(Tinymist, 'available');
    await http().get('/api/editor/availability').expect(401);
    availability.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await http()
      .get('/api/editor/availability')
      .auth(token, { type: 'bearer' })
      .expect(200, { available: false });
    await http()
      .get('/api/editor/availability')
      .auth(token, { type: 'bearer' })
      .expect(200, { available: true });
    expect(engines).toHaveLength(0);
  });
  it('keeps independent unsaved buffers, validates versions, and exposes only safe definitions', async () => {
    const a = await create(),
      b = await create();
    await patch(a, '= Unsaved').expect(200);
    await patch(a, '= Stale', 1).expect(409);
    await patch(b, '= Other buffer').expect(200);
    const original = await http()
      .get(`/api/projects/${project.projectId}/files/${project.mainFileId}`)
      .auth(token, { type: 'bearer' })
      .expect(200);
    expect(original.body.content).toContain('Saved heading');
    expect(await db.manager.countBy(ProjectRevision, { projectId: project.projectId })).toBe(2);
    await query(a, 'outline', 1).expect(409);
    await query(a, 'outline', 2).expect(200);
    await query(b, 'completion', 2, { position: { line: 0, character: 3 } }).expect(200);
    expect(engines).toHaveLength(2);
    expect(engines[1]?.documents.get('file:///input/main.typ')).toBe('= Other buffer');
    expect(engines[1]?.request).toHaveBeenLastCalledWith('textDocument/completion', {
      textDocument: { uri: 'file:///input/main.typ' },
      position: { line: 0, character: 3 },
    });
    expect(engines.some((e) => [...e.documents.values()].includes('= Unsaved'))).toBe(true);
    expect(engines.some((e) => [...e.documents.values()].includes('= Other buffer'))).toBe(true);
    await http()
      .post(`/api/projects/${project.projectId}/editor-sessions`)
      .auth(token, { type: 'bearer' })
      .send({})
      .expect(429);
    const other = await account();
    await patch(a, 'not mine', 2, other.token).expect(404);
    const anotherSession = (await app.get(SessionService).create(owner, 'other credential'))
      .accessToken;
    await patch(a, 'not this session', 2, anotherSession).expect(404);
  });
  it('previews exact unsaved text through the common queue, rejects other sessions, and expires artifacts on close', async () => {
    const e = await create();
    await patch(e, '= Unsaved PDF').expect(200);
    const queued = await http()
      .post(`/api/editor-sessions/${e.id}/previews`)
      .auth(token, { type: 'bearer' })
      .send({})
      .expect(202);
    expect(queued.body).toMatchObject({
      editorSessionId: e.id,
      revisionId: null,
      isCurrentDraft: true,
      status: 'queued',
    });
    await http()
      .post(`/api/editor-sessions/${e.id}/previews`)
      .auth(token, { type: 'bearer' })
      .send({})
      .expect(409);
    await app.get(CompileProcessor).process(queued.body.id as number);
    expect(compile.mock.calls[0]![0].files[0]!.content.toString()).toBe('= Unsaved PDF');
    expect(compile.mock.calls[0]![0].files).toHaveLength(1);
    await http()
      .get(`/api/editor-sessions/${e.id}/previews/${queued.body.id}/pdf`)
      .auth(token, { type: 'bearer' })
      .expect(200);
    const second = (await app.get(SessionService).create(owner, 'other')).accessToken;
    await http()
      .get(`/api/projects/${project.projectId}/compilations/${queued.body.id}`)
      .auth(second, { type: 'bearer' })
      .expect(404);
    await patch(e, '= Newer draft', 2).expect(200);
    const stale = await http()
      .get(`/api/editor-sessions/${e.id}/previews/${queued.body.id}`)
      .auth(token, { type: 'bearer' })
      .expect(200);
    expect(stale.body.isCurrentDraft).toBe(false);
    await http().delete(`/api/editor-sessions/${e.id}`).auth(token, { type: 'bearer' }).expect(204);
    await http()
      .get(`/api/projects/${project.projectId}/compilations/${queued.body.id}/pdf`)
      .auth(token, { type: 'bearer' })
      .expect(404);
    expect(await db.manager.countBy(ProjectRevision, { projectId: project.projectId })).toBe(2);
  });
  it('uses one-use WebSocket tickets, rejects foreign origins and blocks unsafe LSP methods/URIs', async () => {
    const e = await create();
    await expect(connect(e, { origin: 'https://untrusted.test' })).rejects.toThrow();
    const ws = await connect(e);
    expect(
      await rpc(ws, 'initialize', {
        rootUri: 'file:///etc',
        initializationOptions: { rootPath: '/etc' },
      }),
    ).toMatchObject({ result: { capabilities: { positionEncoding: 'utf-16' } } });
    expect(
      await rpc(ws, 'workspace/executeCommand', { command: 'tinymist.exportPdf' }),
    ).toMatchObject({ error: { code: -32601 } });
    expect(
      await rpc(ws, 'textDocument/definition', {
        textDocument: { uri: 'file:///etc/passwd' },
        position: { line: 0, character: 0 },
      }),
    ).toHaveProperty('error');
    expect(
      await rpc(ws, 'textDocument/didChange', {
        textDocument: { uri: e.files[0]!.uri, version: 2 },
        contentChanges: [{ text: '= WebSocket draft' }],
      }),
    ).toMatchObject({ result: { documentVersion: 2 } });
    await expect(connect(e)).rejects.toThrow();
    const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()));
    await http().post('/api/auth/logout').auth(token, { type: 'bearer' }).expect(204);
    ws.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'revoked',
        method: 'textDocument/documentSymbol',
        params: { textDocument: { uri: e.files[0]!.uri } },
      }),
    );
    await closed;
  });
  it('rejects stale in-flight results and suppresses diagnostics from a previous generation', async () => {
    const e = await create(),
      engine = engines[0]!;
    let complete!: (value: unknown) => void;
    engine.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const requestQuery = query(e, 'formatting', 1).expect(409);
    const running = requestQuery.then((response) => response);
    for (let n = 0; n < 50 && !complete; n++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    await patch(e, '= Changed').expect(200);
    engine.onNotification?.({
      method: 'textDocument/publishDiagnostics',
      params: { uri: 'file:///input/main.typ', diagnostics: [{ message: 'old error' }] },
    });
    complete([]);
    await running;
    const diagnostics = await query(e, 'diagnostics', 2).expect(200);
    expect(diagnostics.body.result.diagnostics).toEqual([]);
  });
  it('checks preview authorization again in the worker after web session revocation', async () => {
    const e = await create();
    const preview = await http()
      .post(`/api/editor-sessions/${e.id}/previews`)
      .auth(token, { type: 'bearer' })
      .send({})
      .expect(202);
    await http().post('/api/auth/logout').auth(token, { type: 'bearer' }).expect(204);
    await app.get(CompileProcessor).process(preview.body.id as number);
    expect(compile).not.toHaveBeenCalled();
    expect(
      await db.manager.findOneByOrFail(CompileJob, { id: preview.body.id as number }),
    ).toMatchObject({ status: 'cancelled', errorCode: 'ACCESS_REVOKED' });
  });
  (process.env.TEST_TINYMIST_DOCKER_IMAGE || process.env.TEST_TINYMIST_BINARY_PATH ? it : it.skip)(
    'runs real sandboxed Tinymist completion, formatting, definitions, outline and versioned diagnostics',
    async () => {
      jest.restoreAllMocks();
      await http()
        .get('/api/editor/availability')
        .auth(token, { type: 'bearer' })
        .expect(200, { available: true });
      const catalog = await http()
        .get('/api/compiler/catalog')
        .auth(token, { type: 'bearer' })
        .expect(200);
      expect(catalog.body.packages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ import: '@preview/editor-catalog:0.1.0' }),
        ]),
      );
      const e = await create();
      const definition = await query(e, 'definition', 1, {
        position: { line: 2, character: 3 },
      }).expect(200);
      expect(JSON.stringify(definition.body)).toContain(e.files[0]!.uri);
      expect(JSON.stringify(definition.body)).not.toContain('file:///');
      const formatting = await query(e, 'formatting').expect(200);
      expect(formatting.body.result.length).toBeGreaterThan(0);
      const completion = await query(e, 'completion', 1, {
        position: { line: 2, character: 4 },
      }).expect(200);
      expect(completion.body.result).toBeTruthy();
      await patch(e, '#ta').expect(200);
      const edited = await query(e, 'completion', 2, {
        position: { line: 0, character: 3 },
      }).expect(200);
      expect(JSON.stringify(edited.body.result)).toContain('"table"');

      const outline = await http()
        .get(`/api/projects/${project.projectId}/outline`)
        .auth(token, { type: 'bearer' })
        .expect(200);
      expect(JSON.stringify(outline.body)).toContain('Saved heading');
      await patch(e, '#let x = (', 2).expect(200);
      let found = false;
      for (let n = 0; n < 30; n++) {
        const result = await query(e, 'diagnostics', 3).expect(200);
        if (JSON.stringify(result.body.result).includes('unclosed delimiter')) {
          found = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(found).toBe(true);
      await patch(e, '#import "@preview/editor-catalog:0.1.0": *\n#gre', 3).expect(200);
      const fromCatalog = await query(e, 'completion', 4, {
        position: { line: 1, character: 4 },
      }).expect(200);
      expect(JSON.stringify(fromCatalog.body.result)).toContain('greeting');
    },
  );
});
