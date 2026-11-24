import { materializeCatalog } from '../compilation/infrastructure/typst-catalog';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  type OnModuleDestroy,
} from '@nestjs/common';
import { DataSource, In } from 'typeorm';
import type { UserActor } from '../../common/actor/actor';
import { requireScope, requireWeb } from '../../common/actor/access-policy';
import { AppConfigService } from '../../config/app-config.service';
import { ProjectsService } from '../projects/application/projects.service';
import { WebSession } from '../identity/infrastructure/persistence/entities/web-session.entity';
import { BlobStorage } from '../files/infrastructure/blob-storage';
import { Blob } from '../files/infrastructure/persistence/entities/blob.entity';
import { ProjectRevision } from '../revisions/infrastructure/persistence/entities/project-revision.entity';
import { ProjectSnapshot } from '../revisions/infrastructure/persistence/entities/project-snapshot.entity';
import { readSnapshotFiles } from '../projects/infrastructure/persistence/read-snapshot-files';
import { validateText, applyTextChanges, type DraftFile } from '../projects/domain/text-changes';
import { stageSnapshot, writeSnapshot } from '../revisions/infrastructure/write-snapshot';
import {
  lockCompileAdmission,
  queueCompilation,
} from '../compilation/infrastructure/queue-compilation';
import { CompileJob } from '../compilation/infrastructure/persistence/entities/compile-job.entity';
import { CompilationsService } from '../compilation/application/compilations.service';
import {
  checkPosition,
  editorUri,
  internalUri,
  publicLspResult,
  staleDocument,
} from './editor-policy';
import type { EditorQueryDto, EditorSessionDto } from './editor.dto';
import { Tinymist, type LspMessage } from './tinymist';
import { createTinymistRuntime, type TinymistRuntime } from './tinymist-runtime';

interface EditorFile extends DraftFile {
  documentVersion: number;
  materializedVersion: number;
}
export interface EditorEntry {
  id: string;
  actor: UserActor;
  projectId: number;
  revisionId: number;
  mainFileId: number;
  directory: string;
  files: Map<number, EditorFile>;
  expiresAt: number;
  lastActivity: number;
  epoch: number;
  engineEpoch: number;
  engine?: Tinymist;
  starting?: Promise<Tinymist>;
  refresh?: NodeJS.Timeout;
  restarting?: Promise<Tinymist>;
  ticketHash: string | null;
  ticketExpiresAt: number;
  diagnostics: Map<number, unknown[]>;
  send?: (message: LspMessage) => void;
  closeSocket?: () => void;
  temporary: boolean;
}
const methods = {
  completion: 'textDocument/completion',
  hover: 'textDocument/hover',
  definition: 'textDocument/definition',
  formatting: 'textDocument/formatting',
  outline: 'textDocument/documentSymbol',
} as const;
const hash = (token: string) => createHash('sha256').update(token).digest('hex');

@Injectable()
export class EditorService implements OnModuleDestroy {
  private readonly entries = new Map<string, EditorEntry>();
  private pending = 0;
  private readonly pendingOwners = new Map<number, number>();
  private readonly sweep: NodeJS.Timeout;
  private readonly runtime: TinymistRuntime;
  constructor(
    private readonly db: DataSource,
    private readonly projects: ProjectsService,
    private readonly storage: BlobStorage,
    private readonly config: AppConfigService,
    private readonly compilations: CompilationsService,
  ) {
    this.runtime = createTinymistRuntime(config);
    this.sweep = setInterval(() => {
      void this.expire();
    }, 5000);
    this.sweep.unref();
  }
  async onModuleDestroy() {
    clearInterval(this.sweep);
    await Promise.all([...this.entries.values()].map((e) => this.dispose(e)));
  }
  async availability(actor: UserActor) {
    requireWeb(actor);
    return { available: await Tinymist.available(this.runtime) };
  }
  async create(
    actor: UserActor,
    projectId: number,
    revisionId?: number,
  ): Promise<EditorSessionDto> {
    requireWeb(actor);
    await this.active(actor);
    const entry = await this.allocate(actor, projectId, revisionId, false);
    return this.describe(entry);
  }
  async get(actor: UserActor, id: string) {
    const e = await this.owned(actor, id);
    return {
      id: e.id,
      projectId: e.projectId,
      revisionId: e.revisionId,
      mainFileId: e.mainFileId,
      expiresAt: new Date(e.expiresAt).toISOString(),
      files: this.files(e),
    };
  }
  async ticket(actor: UserActor, id: string) {
    const e = await this.owned(actor, id);
    return this.issueTicket(e);
  }
  async consumeTicket(id: string, token: string): Promise<EditorEntry> {
    const e = this.entries.get(id);
    if (
      !e ||
      !e.ticketHash ||
      e.ticketExpiresAt < Date.now() ||
      e.ticketHash !== hash(token) ||
      e.send
    )
      throw new NotFoundException('Editor session not found');
    e.ticketHash = null;
    await this.owned(e.actor, id);
    return e;
  }
  async remove(actor: UserActor, id: string) {
    await this.dispose(await this.owned(actor, id));
  }
  async update(actor: UserActor, id: string, fileId: number, expected: number, content: string) {
    const e = await this.owned(actor, id);
    const file = this.file(e, fileId);
    if (file.documentVersion !== expected) throw staleDocument();
    validateText(content);
    const draft = applyTextChanges(
      { mainFileId: e.mainFileId, contextText: '', files: [...e.files.values()] },
      [{ type: 'updateText', fileId, content }],
    );
    const updated = draft.files.find((f) => f.fileId === fileId)!;
    Object.assign(file, updated, { documentVersion: expected + 1 });
    e.epoch++;
    e.diagnostics.clear();
    e.engineEpoch = -1;
    e.engine?.notify('textDocument/didChange', {
      textDocument: { uri: internalUri(file.path), version: file.documentVersion },
      contentChanges: [{ text: content }],
    });
    // REST language requests use the open buffers. Only a diagnostics consumer needs
    // a fresh engine for unversioned native diagnostics after a change.
    if (e.send) {
      if (e.refresh) clearTimeout(e.refresh);
      e.refresh = setTimeout(() => {
        e.refresh = undefined;
        void this.restart(e).catch(() => undefined);
      }, 300);
      e.refresh.unref();
    }
    return { fileId, documentVersion: file.documentVersion };
  }
  async query(actor: UserActor, id: string, input: EditorQueryDto) {
    const e = await this.owned(actor, id);
    const file = this.file(e, input.fileId);
    if (file.documentVersion !== input.documentVersion) throw staleDocument();
    const epoch = e.epoch;
    if (input.method === 'diagnostics') {
      if (e.engineEpoch !== epoch) await this.restart(e);
      if (e.epoch !== epoch) throw staleDocument();
      return {
        revisionId: e.revisionId,
        fileId: file.fileId,
        documentVersion: file.documentVersion,
        result: {
          pending: !e.diagnostics.has(file.fileId),
          diagnostics: e.diagnostics.get(file.fileId) ?? [],
        },
      };
    }
    const method = methods[input.method];
    const params: Record<string, unknown> = { textDocument: { uri: internalUri(file.path) } };
    if (['completion', 'hover', 'definition'].includes(input.method))
      params.position = checkPosition(file.content!, input.position);
    if (input.method === 'formatting') params.options = { tabSize: 2, insertSpaces: true };
    try {
      const server = await (e.restarting ?? this.engine(e));
      if (e.epoch !== epoch || !this.entries.has(e.id)) throw staleDocument();
      const result = await server.request(method, params);
      if (e.epoch !== epoch || !this.entries.has(e.id)) throw staleDocument();
      const uris = new Map(
        [...e.files.values()].map((f) => [internalUri(f.path), editorUri(e.id, f.fileId)]),
      );
      return {
        revisionId: e.revisionId,
        fileId: file.fileId,
        documentVersion: file.documentVersion,
        result: publicLspResult(result, uris),
      };
    } catch (error) {
      if (e.epoch !== epoch) throw staleDocument();
      throw error;
    }
  }
  async outline(actor: UserActor, projectId: number, revisionId?: number) {
    requireScope(actor, 'documents:read');
    const e = await this.allocate(actor, projectId, revisionId, true);
    try {
      const results = [];
      for (const f of e.files.values())
        if (f.contentKind === 'text' && f.path.endsWith('.typ'))
          results.push(await this.queryTemporary(e, f));
      return { projectId, revisionId: e.revisionId, source: 'syntax' as const, files: results };
    } finally {
      await this.dispose(e);
    }
  }
  async preview(actor: UserActor, id: string, requestId: string) {
    const e = await this.owned(actor, id),
      epoch = e.epoch;
    const draft = {
      mainFileId: e.mainFileId,
      contextText: '',
      files: [...e.files.values()].map((f) => ({ ...f })),
    };
    const versions = Object.fromEntries(
      [...e.files.values()]
        .filter((f) => f.contentKind === 'text')
        .map((f) => [String(f.fileId), f.documentVersion]),
    );
    const staged = await stageSnapshot(this.storage, actor.userId, draft, this.db.manager);
    const job = await this.db.transaction(async (manager) => {
      await lockCompileAdmission(manager);
      await this.projects.ownedProject(manager, actor, e.projectId, true);
      await this.active(actor);
      if (!this.entries.has(id) || e.epoch !== epoch) throw staleDocument();
      const pending = await manager.findOneBy(CompileJob, {
        editorSessionId: id,
        status: In(['queued', 'running']),
      });
      if (pending)
        throw new ConflictException({
          code: 'PREVIEW_PENDING',
          message: 'Wait for the current preview before requesting another',
        });
      const { snapshot } = await writeSnapshot(manager, actor.userId, e.projectId, draft, staged);
      return queueCompilation(
        manager,
        actor,
        snapshot,
        {
          editorSessionId: id,
          editorExpiresAt: new Date(Math.min(e.expiresAt, Date.now() + 600000)),
          documentVersions: versions,
        },
        requestId,
      );
    });
    return this.previewResult(actor, id, job.id);
  }
  async previewResult(actor: UserActor, id: string, jobId: number) {
    const e = await this.owned(actor, id);
    const job = await this.db.manager.findOneBy(CompileJob, {
      id: jobId,
      editorSessionId: id,
      ownerId: actor.userId,
      editorCredentialId: actor.credentialId,
    });
    if (!job) throw new NotFoundException('Preview not found');
    return {
      ...(await this.compilations.get(actor, e.projectId, jobId)),
      isCurrentDraft: Object.entries(job.documentVersions ?? {}).every(
        ([file, version]) => e.files.get(Number(file))?.documentVersion === version,
      ),
    };
  }
  async previewPdf(actor: UserActor, id: string, jobId: number) {
    await this.previewResult(actor, id, jobId);
    const e = await this.owned(actor, id);
    return this.compilations.pdf(actor, e.projectId, jobId);
  }
  async disconnected(entry: EditorEntry) {
    if (this.entries.get(entry.id) === entry) await this.dispose(entry);
  }
  async authorized(e: EditorEntry) {
    try {
      await this.owned(e.actor, e.id, false);
      return true;
    } catch {
      return false;
    }
  }
  private async allocate(
    actor: UserActor,
    projectId: number,
    revisionId: number | undefined,
    temporary: boolean,
  ): Promise<EditorEntry> {
    const ownerCount =
      [...this.entries.values()].filter((e) => e.actor.userId === actor.userId).length +
      (this.pendingOwners.get(actor.userId) ?? 0);
    if (ownerCount >= 2 || this.entries.size + this.pending >= 4)
      throw new HttpException(
        {
          code: 'EDITOR_QUOTA',
          message: 'At most two editor workspaces per owner and four per API process',
        },
        429,
      );
    this.pending++;
    this.pendingOwners.set(actor.userId, (this.pendingOwners.get(actor.userId) ?? 0) + 1);
    let directory: string | undefined;
    try {
      const project = await this.projects.ownedProject(this.db.manager, actor, projectId);
      const revision = await this.db.manager.findOneBy(ProjectRevision, {
        id: revisionId ?? project.currentRevisionId,
        projectId,
      });
      if (!revision) throw new NotFoundException('Revision not found');
      const snapshot = await this.db.manager.findOneByOrFail(ProjectSnapshot, {
        id: revision.snapshotId,
        projectId,
      });
      const source = await readSnapshotFiles(this.db.manager, projectId, snapshot.id, actor.userId);
      const blobs = await this.db
        .getRepository(Blob)
        .createQueryBuilder('blob')
        .addSelect('blob.storageKey')
        .where('blob.ownerId=:owner AND blob.id IN (:...ids)', {
          owner: actor.userId,
          ids: source.map((f) => f.blobId),
        })
        .getMany();
      const byId = new Map(blobs.map((b) => [b.id, b]));
      const root = resolve(this.config.editorWorkPath);
      await mkdir(root, { recursive: true, mode: 0o700 });
      directory = await mkdtemp(join(root, 'session-'));
      await materializeCatalog(this.config.typstCatalogPath, join(directory, 'catalog'));
      const files = new Map<number, EditorFile>();
      for (const f of source) {
        const bytes = await this.storage.read(actor.userId, byId.get(f.blobId!)!);
        const target = join(directory, 'input', f.path);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, bytes, { mode: 0o600, flag: 'wx' });
        files.set(f.fileId, {
          ...f,
          ...(f.contentKind === 'text' ? { content: bytes.toString('utf8') } : {}),
          documentVersion: 1,
          materializedVersion: 1,
        });
      }
      const e: EditorEntry = {
        id: randomUUID(),
        actor: { ...actor },
        projectId,
        revisionId: revision.id,
        mainFileId: snapshot.mainFileId,
        directory,
        files,
        epoch: 1,
        engineEpoch: 1,
        expiresAt: Date.now() + 3600000,
        lastActivity: Date.now(),
        ticketHash: null,
        ticketExpiresAt: 0,
        diagnostics: new Map(),
        temporary,
      };
      this.entries.set(e.id, e);
      try {
        await this.engine(e);
        return e;
      } catch (error) {
        await this.dispose(e);
        throw error;
      }
    } finally {
      this.pending--;
      const remaining = Math.max(0, (this.pendingOwners.get(actor.userId) ?? 1) - 1);
      if (remaining) this.pendingOwners.set(actor.userId, remaining);
      else this.pendingOwners.delete(actor.userId);
      if (directory && ![...this.entries.values()].some((e) => e.directory === directory))
        await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  private async engine(e: EditorEntry): Promise<Tinymist> {
    if (!this.entries.has(e.id)) throw new NotFoundException('Editor session not found');
    if (e.starting) return e.starting;
    if (e.engine) return e.engine;
    const epoch = e.epoch;
    const files = [...e.files.values()]
      .filter((f) => f.contentKind === 'text')
      .map((f) => ({
        fileId: f.fileId,
        path: f.path,
        version: f.documentVersion,
        materialized: f.materializedVersion,
        content: f.content!,
      }));
    e.starting = (async () => {
      for (const f of files)
        if (f.version !== f.materialized) {
          await writeFile(join(e.directory, 'input', f.path), f.content, { mode: 0o600 });
          const current = e.files.get(f.fileId)!;
          current.materializedVersion = f.version;
        }
      const server = await Tinymist.start(
        this.runtime,
        join(e.directory, 'input'),
        join(e.directory, 'catalog'),
      );
      if (!this.entries.has(e.id)) {
        await server.close();
        throw new NotFoundException('Editor session not found');
      }
      e.engine = server;
      e.engineEpoch = e.epoch === epoch ? epoch : -1;
      server.onExit = () => {
        if (e.engine === server) {
          e.engine = undefined;
          void this.dispose(e);
        }
      };
      server.onNotification = (message) => {
        if (
          e.engine !== server ||
          e.engineEpoch !== e.epoch ||
          e.engineEpoch !== epoch ||
          message.method !== 'textDocument/publishDiagnostics'
        )
          return;
        const params = message.params as { uri?: string; diagnostics?: unknown[] } | undefined;
        const f = files.find((f) => internalUri(f.path) === params?.uri);
        if (!f || !Array.isArray(params?.diagnostics)) return;
        const uris = new Map(files.map((f) => [internalUri(f.path), editorUri(e.id, f.fileId)]));
        const diagnostics = publicLspResult(params.diagnostics, uris) as unknown[];
        e.diagnostics.set(f.fileId, diagnostics);
        e.send?.({
          jsonrpc: '2.0',
          method: 'textDocument/publishDiagnostics',
          params: { uri: editorUri(e.id, f.fileId), version: f.version, diagnostics },
        });
      };
      // The materialized workspace is fixed for this epoch; unversioned native diagnostics are safe to tag only until the next edit.
      for (const f of files) {
        // A patch can arrive while the runtime is starting. Open the latest buffer
        // before exposing the initialized engine to any other query.
        const current = e.files.get(f.fileId)!;
        server.notify('textDocument/didOpen', {
          textDocument: {
            uri: internalUri(f.path),
            languageId: 'typst',
            version: current.documentVersion,
            text: current.content!,
          },
        });
      }
      await server.request('workspace/executeCommand', {
        command: 'tinymist.pinMain',
        arguments: ['/input/' + e.files.get(e.mainFileId)!.path],
      });
      await server.request('textDocument/documentSymbol', {
        textDocument: { uri: internalUri(e.files.get(e.mainFileId)!.path) },
      });
      return server;
    })().finally(() => {
      e.starting = undefined;
    });
    return e.starting;
  }
  private restart(e: EditorEntry): Promise<Tinymist> {
    if (e.restarting) return e.restarting;
    if (e.refresh) {
      clearTimeout(e.refresh);
      e.refresh = undefined;
    }
    e.restarting = (async () => {
      if (e.starting) await e.starting;
      if (e.engine && e.engineEpoch === e.epoch) return e.engine;
      const old = e.engine;
      e.engine = undefined;
      await old?.close();
      e.diagnostics.clear();
      return this.engine(e);
    })().finally(() => {
      e.restarting = undefined;
    });
    return e.restarting;
  }
  private async queryTemporary(e: EditorEntry, f: EditorFile) {
    const epoch = e.epoch;
    const result = await (
      await this.engine(e)
    ).request('textDocument/documentSymbol', { textDocument: { uri: internalUri(f.path) } });
    if (e.epoch !== epoch) throw staleDocument();
    return { fileId: f.fileId, path: f.path, documentVersion: 1, symbols: result };
  }
  private file(e: EditorEntry, id: number) {
    const file = e.files.get(id);
    if (!file || file.contentKind !== 'text')
      throw new NotFoundException('Text file not in this workspace');
    return file;
  }
  private files(e: EditorEntry) {
    return [...e.files.values()].map((f) => ({
      fileId: f.fileId,
      path: f.path,
      contentKind: f.contentKind,
      mediaType: f.mediaType,
      sha256: f.sha256,
      sizeBytes: f.sizeBytes,
      documentVersion: f.documentVersion,
      uri: editorUri(e.id, f.fileId),
    }));
  }
  private issueTicket(e: EditorEntry) {
    const token = randomBytes(32).toString('base64url');
    e.ticketHash = hash(token);
    e.ticketExpiresAt = Date.now() + 30000;
    return { ticket: token, expiresAt: new Date(e.ticketExpiresAt).toISOString() };
  }
  private describe(e: EditorEntry): EditorSessionDto {
    const ticket = this.issueTicket(e);
    return {
      id: e.id,
      projectId: e.projectId,
      revisionId: e.revisionId,
      mainFileId: e.mainFileId,
      files: this.files(e),
      webSocketPath: `/api/editor-sessions/${e.id}/lsp`,
      ticket: ticket.ticket,
      ticketExpiresAt: ticket.expiresAt,
      expiresAt: new Date(e.expiresAt).toISOString(),
    };
  }
  private async owned(actor: UserActor, id: string, touch = true) {
    requireWeb(actor);
    const e = this.entries.get(id);
    if (
      !e ||
      e.actor.userId !== actor.userId ||
      e.actor.credentialId !== actor.credentialId ||
      e.temporary
    )
      throw new NotFoundException('Editor session not found');
    if (e.expiresAt <= Date.now() || e.lastActivity + 600000 <= Date.now()) {
      await this.dispose(e);
      throw new NotFoundException('Editor session expired');
    }
    await this.active(actor);
    await this.projects.ownedProject(this.db.manager, actor, e.projectId);
    if (touch) e.lastActivity = Date.now();
    return e;
  }
  private async active(actor: UserActor) {
    const session = await this.db
      .getRepository(WebSession)
      .createQueryBuilder('session')
      .innerJoinAndSelect('session.user', 'user')
      .where('session.id=:id AND session.userId=:owner', {
        id: actor.credentialId,
        owner: actor.userId,
      })
      .getOne();
    if (
      !session ||
      session.revokedAt ||
      session.expiresAt.getTime() <= Date.now() ||
      session.authVersion !== session.user.authVersion ||
      !session.user.emailVerifiedAt
    )
      throw new NotFoundException('Active web session not found');
  }
  private async dispose(e: EditorEntry) {
    if (!this.entries.delete(e.id)) return;
    if (e.refresh) clearTimeout(e.refresh);
    const engine = e.engine;
    e.engine = undefined;
    e.closeSocket?.();
    await engine?.close();
    await (e.restarting ?? e.starting)?.catch(() => undefined);
    await this.db.manager
      .update(CompileJob, { editorSessionId: e.id }, { editorExpiresAt: new Date() })
      .catch(() => undefined);
    await rm(e.directory, { recursive: true, force: true }).catch(() => undefined);
  }
  private async expire() {
    for (const e of this.entries.values()) {
      if (e.temporary) continue;
      const idle = e.lastActivity;
      try {
        if (e.expiresAt <= Date.now() || idle + 600000 <= Date.now()) await this.dispose(e);
        else {
          await this.active(e.actor);
          await this.projects.ownedProject(this.db.manager, e.actor, e.projectId);
        }
      } catch {
        await this.dispose(e);
      }
    }
  }
}
