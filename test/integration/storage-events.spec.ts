import { createToken, hashToken } from '../../src/modules/identity/domain/tokens';
import { boundedMaintenanceQuery } from '../../src/infrastructure/database/bounded-maintenance-query';
import {
  IdentityChallenge,
  ChallengeKind,
} from '../../src/modules/identity/infrastructure/persistence/entities/identity-challenge.entity';
import 'dotenv/config';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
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
import { BlobStorage } from '../../src/modules/files/infrastructure/blob-storage';
import { LocalBlobStorage } from '../../src/modules/files/infrastructure/local-blob-storage';
import {
  OWNER_LIMITS,
  ownerUsage,
  publishBlobs,
} from '../../src/modules/files/infrastructure/owner-quota';
import { Blob } from '../../src/modules/files/infrastructure/persistence/entities/blob.entity';
import { User } from '../../src/modules/identity/infrastructure/persistence/entities/user.entity';
import { SessionService } from '../../src/modules/identity/application/session.service';
import { ProjectCreatedDto } from '../../src/modules/projects/http/projects.dto';
import { CompileProcessor } from '../../src/modules/compilation/application/compile-processor.service';
import { TypstRunner } from '../../src/modules/compilation/domain/compilation';
import { ProjectEvents } from '../../src/modules/projects/application/project-events.service';
import { AuditEvent } from '../../src/modules/audit/infrastructure/persistence/entities/audit-event.entity';
import { pngResource } from '../fixtures/resources';
import { pdfFixture } from '../fixtures/materials';

interface Event {
  id: string;
  data: { projectId: number; revisionId: number; reset?: boolean };
}
describe('P9 owner-wide quotas and project event streams', () => {
  let app: INestApplication,
    db: DataSource,
    root: string,
    origin: string,
    owner: User,
    token: string,
    project: ProjectCreatedDto,
    accounts: number[];
  let streams: { reader: ReadableStreamDefaultReader<Uint8Array>; abort: AbortController }[];
  const http = () => request(app.getHttpServer());
  const account = async () => {
    const email = `limits-${randomUUID()}@example.test`;
    const user = await db.manager.save(User, {
      email,
      normalizedEmail: email,
      emailVerifiedAt: new Date(),
    });
    accounts.push(user.id);
    return {
      user,
      token: (await app.get(SessionService).create(user, 'Quota and events tests')).accessToken,
    };
  };
  const save = async (content: string) => {
    const result = await http()
      .post(`/api/projects/${project.projectId}/changes`)
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({
        baseRevisionId: project.revisionId,
        operations: [{ type: 'updateText', fileId: project.mainFileId, content }],
      })
      .expect(201);
    project = { ...project, ...result.body };
    return result;
  };
  const fill = async (remaining = 0) => {
    const usage = await ownerUsage(db.manager, owner.id);
    await db.manager.save(Blob, {
      ownerId: owner.id,
      storageKey: `${owner.id}/${'f'.repeat(64)}`,
      sha256: 'f'.repeat(64),
      sizeBytes: OWNER_LIMITS.bytes - usage.bytes - remaining,
      mediaType: 'application/octet-stream',
    });
  };
  const stream = async (lastId?: string) => {
    const abort = new AbortController();
    const response = await fetch(`${origin}/api/projects/${project.projectId}/events`, {
      headers: { Authorization: 'Bearer ' + token, ...(lastId ? { 'Last-Event-ID': lastId } : {}) },
      signal: abort.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const reader = response.body!.getReader();
    streams.push({ reader, abort });
    let pending = '';
    return {
      reader,
      abort,
      next: async (): Promise<Event> => {
        for (;;) {
          const boundary = pending.indexOf('\n\n');
          if (boundary >= 0) {
            const part = pending.slice(0, boundary);
            pending = pending.slice(boundary + 2);
            const id = /^id: (.+)$/m.exec(part)?.[1],
              data = /^data: (.+)$/m.exec(part)?.[1];
            if (id && data) return { id, data: JSON.parse(data) as Event['data'] };
            continue;
          }
          const result = await reader.read();
          if (result.done) throw new Error('Stream ended');
          pending += new TextDecoder().decode(result.value);
        }
      },
    };
  };
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'typstoria-storage-events-'));
    const config = new AppConfigService(
      validateEnvironment({
        ...process.env,
        MCP_OAUTH_COOKIE_KEY: '',
        MCP_PUBLIC_ORIGIN: '',
        BLOB_STORAGE_PATH: join(root, 'blobs'),
      }),
    );
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AppConfigService)
      .useValue(config)
      .overrideProvider(BlobStorage)
      .useValue(new LocalBlobStorage(config))
      .overrideProvider(TypstRunner)
      .useValue({
        compile: async () => ({
          status: 'succeeded',
          errorCode: null,
          diagnostics: [],
          compilerFingerprint: 'a'.repeat(64),
          pdf: pdfFixture(['Quota preview']),
        }),
      })
      .compile();
    app = module.createNestApplication({ logger: false, bodyParser: false });
    configureApplication(app);
    await app.listen(0, '127.0.0.1');
    db = app.get(DataSource);
    origin = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
  });
  beforeEach(async () => {
    accounts = [];
    streams = [];
    const who = await account();
    owner = who.user;
    token = who.token;
    project = (
      await http()
        .post('/api/projects')
        .auth(token, { type: 'bearer' })
        .set('Idempotency-Key', randomUUID())
        .send({ title: 'Quota fixture' })
        .expect(201)
    ).body as ProjectCreatedDto;
  });
  afterEach(async () => {
    for (const { reader, abort } of streams) {
      await reader.cancel().catch(() => undefined);
      abort.abort();
    }
    app.get(ProjectEvents).onModuleDestroy();
    await db.transaction(async (manager) => {
      await boundedMaintenanceQuery(
        manager.queryRunner!,
        'DELETE FROM users WHERE id=ANY($1::int[])',
        [accounts],
      );
      await boundedMaintenanceQuery(manager.queryRunner!, 'SET CONSTRAINTS ALL IMMEDIATE');
    });
  }, 90_000);
  afterAll(async () => {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  });
  it('serializes competing blob publications and bills reused bytes once', async () => {
    await fill(8);
    const objects = ['one', 'two'].map((name) => {
      const bytes = Buffer.from(name + '!!!');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      return {
        sha256,
        storageKey: `${owner.id}/${sha256}`,
        sizeBytes: bytes.length,
        mediaType: 'text/plain',
      };
    });
    const results = await Promise.allSettled(
      objects.map((blob) => db.transaction((manager) => publishBlobs(manager, owner.id, [blob]))),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(failed.reason).toMatchObject({ status: 429 });
    const winner = objects[results.findIndex((r) => r.status === 'fulfilled')]!;
    await db.transaction((manager) => publishBlobs(manager, owner.id, [winner, winner]));
    const usage = (
      await http().get('/api/storage/usage').auth(token, { type: 'bearer' }).expect(200)
    ).body;
    expect(usage.usedBytes).toBe(OWNER_LIMITS.bytes - 2);
    expect(usage.blobs).toBe(3);
  });
  it('enforces storage limits across web writes/imports/templates/proposals and fails PDF publication without retries', async () => {
    await fill();
    const usage = (
      await http().get('/api/storage/usage').auth(token, { type: 'bearer' }).expect(200)
    ).body;
    expect(usage.usedBytes).toBe(usage.maxBytes);
    const expectQuota = (r: request.Response) =>
      expect(r.body.error.code).toBe('OWNER_STORAGE_QUOTA');
    expectQuota(
      await http()
        .post(`/api/projects/${project.projectId}/changes`)
        .auth(token, { type: 'bearer' })
        .set('Idempotency-Key', randomUUID())
        .send({
          baseRevisionId: project.revisionId,
          operations: [{ type: 'updateText', fileId: project.mainFileId, content: 'new' }],
        })
        .expect(429),
    );
    expectQuota(
      await http()
        .post(`/api/projects/${project.projectId}/uploads`)
        .auth(token, { type: 'bearer' })
        .attach('file', pngResource, { filename: 'new.png', contentType: 'image/png' })
        .expect(429),
    );
    expectQuota(
      await http()
        .post(`/api/projects/${project.projectId}/material-versions`)
        .auth(token, { type: 'bearer' })
        .attach('file', Buffer.from('material'), {
          filename: 'source.txt',
          contentType: 'text/plain',
        })
        .expect(429),
    );
    expectQuota(
      await http()
        .post(`/api/projects/${project.projectId}/template-versions`)
        .auth(token, { type: 'bearer' })
        .send({ title: 'Archive', revisionId: project.revisionId })
        .expect(429),
    );
    expectQuota(
      await http()
        .post('/api/templates/system/article/copy')
        .auth(token, { type: 'bearer' })
        .set('Idempotency-Key', randomUUID())
        .send({})
        .expect(429),
    );
    expectQuota(
      await http()
        .post(`/api/projects/${project.projectId}/proposals`)
        .auth(token, { type: 'bearer' })
        .set('Idempotency-Key', randomUUID())
        .send({
          baseRevisionId: project.revisionId,
          operations: [{ type: 'updateText', fileId: project.mainFileId, content: 'candidate' }],
        })
        .expect(429),
    );
    const job = (
      await http()
        .post(`/api/projects/${project.projectId}/compilations`)
        .auth(token, { type: 'bearer' })
        .send({ revisionId: project.revisionId })
        .expect(202)
    ).body as { id: number };
    await app.get(CompileProcessor).process(job.id);
    const result = (
      await http()
        .get(`/api/projects/${project.projectId}/compilations/${job.id}`)
        .auth(token, { type: 'bearer' })
        .expect(200)
    ).body;
    expect(result).toMatchObject({
      status: 'failed',
      errorCode: 'STORAGE_QUOTA_EXCEEDED',
      artifactAvailable: false,
    });
    const who = await account();
    await http()
      .post('/api/templates/system/article/copy')
      .auth(who.token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({})
      .expect(201);
  });
  it('bounds restore revisions even when all revisions reuse a single snapshot', async () => {
    await db.transaction(async (manager) => {
      await boundedMaintenanceQuery(
        manager.queryRunner!,
        `WITH ids AS (SELECT g AS number,nextval('project_revisions_id_seq') AS id FROM generate_series(2,$2) g)
      INSERT INTO project_revisions(id,project_id,number,parent_revision_id,snapshot_id,actor_id,channel,operation,summary)
      SELECT ids.id,r.project_id,ids.number,COALESCE(lag(ids.id) OVER (ORDER BY ids.number),r.id),r.snapshot_id,r.actor_id,'web','restore','Quota fixture'
      FROM ids CROSS JOIN project_revisions r WHERE r.id=$1`,
        [project.revisionId, OWNER_LIMITS.revisions],
      );
      await boundedMaintenanceQuery(manager.queryRunner!, 'SET CONSTRAINTS ALL IMMEDIATE');
    });
    await db.query('ANALYZE project_revisions');
    await db.query('UPDATE projects SET next_revision_number=$2 WHERE id=$1', [
      project.projectId,
      OWNER_LIMITS.revisions + 1,
    ]);
    const r = await http()
      .post(`/api/projects/${project.projectId}/restore`)
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({ targetRevisionId: project.revisionId, expectedCurrentRevisionId: project.revisionId })
      .expect(429);
    expect(r.body.error.code).toBe('OWNER_HISTORY_QUOTA');
    expect((await ownerUsage(db.manager, owner.id)).revisions).toBe(OWNER_LIMITS.revisions);
    const deletionToken = createToken();
    await db.manager.save(IdentityChallenge, {
      userId: owner.id,
      kind: ChallengeKind.DeleteAccount,
      tokenHash: hashToken(deletionToken),
      expiresAt: new Date(Date.now() + 90000),
    });
    await http().post('/api/auth/delete-account').send({ token: deletionToken }).expect(204);
    expect(await db.manager.countBy(User, { id: owner.id })).toBe(0);
  }, 90_000);
  it('bounds snapshots independently of accepted revision count', async () => {
    await db.transaction(async (manager) => {
      await boundedMaintenanceQuery(
        manager.queryRunner!,
        `WITH copies AS (
      INSERT INTO project_snapshots(project_id,main_file_id,context_text,manifest_hash)
      SELECT s.project_id,s.main_file_id,s.context_text,s.manifest_hash FROM project_snapshots s JOIN project_revisions r ON r.snapshot_id=s.id CROSS JOIN generate_series(2,$2) WHERE r.id=$1 RETURNING id)
      INSERT INTO snapshot_files(snapshot_id,file_id,project_id,owner_id,normalized_path,blob_id,content_kind,media_type)
      SELECT copies.id,f.file_id,f.project_id,f.owner_id,f.normalized_path,f.blob_id,f.content_kind,f.media_type FROM copies CROSS JOIN snapshot_files f JOIN project_revisions r ON r.snapshot_id=f.snapshot_id WHERE r.id=$1`,
        [project.revisionId, OWNER_LIMITS.snapshots],
      );
      await boundedMaintenanceQuery(manager.queryRunner!, 'SET CONSTRAINTS ALL IMMEDIATE');
    });
    const r = await http()
      .post(`/api/projects/${project.projectId}/changes`)
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({
        baseRevisionId: project.revisionId,
        operations: [{ type: 'updateText', fileId: project.mainFileId, content: 'new' }],
      })
      .expect(429);
    expect(r.body.error.code).toBe('OWNER_HISTORY_QUOTA');
    expect((await ownerUsage(db.manager, owner.id)).revisions).toBe(1);
  }, 90_000);
  it('caps completed compilation metadata as well as pending jobs', async () => {
    await db.query(
      `INSERT INTO compile_jobs(project_id,owner_id,revision_id,snapshot_id,input_manifest_hash,status,finished_at)
      SELECT r.project_id,$2,r.id,s.id,s.manifest_hash,'succeeded',now()-interval '40 days'
      FROM project_revisions r JOIN project_snapshots s ON s.id=r.snapshot_id CROSS JOIN generate_series(1,$3) WHERE r.id=$1`,
      [project.revisionId, owner.id, OWNER_LIMITS.compilations],
    );
    const result = await http()
      .post(`/api/projects/${project.projectId}/compilations`)
      .auth(token, { type: 'bearer' })
      .send({ revisionId: project.revisionId })
      .expect(429);
    expect(result.body.error.code).toBe('COMPILE_HISTORY_QUOTA');
  });
  it('streams version hints, replays recent frames and closes revoked sessions', async () => {
    const first = await stream();
    const initial = await first.next();
    expect(initial.data).toMatchObject({
      projectId: project.projectId,
      revisionId: project.revisionId,
      reset: true,
    });
    await save('= First update');
    const changed = await first.next();
    expect(changed.data.revisionId).toBe(project.revisionId);
    await first.reader.cancel();
    first.abort.abort();
    await save('= Second update');
    const reconnect = await stream(initial.id);
    const replay = await reconnect.next(),
      latest = await reconnect.next();
    expect(replay.id).toBe(changed.id);
    expect(latest.data.revisionId).toBe(project.revisionId);
    await db.query('UPDATE web_sessions SET revoked_at=now() WHERE id=$1', [
      Number(token.split('.')[0]),
    ]);
    let ended = false;
    while (!ended) ended = (await reconnect.reader.read()).done;
    expect(ended).toBe(true);
  });
  it('detects late commits below the latest audit ID and isolates stream ownership/quotas', async () => {
    const first = await stream();
    await first.next();
    const other = await account();
    await http()
      .get(`/api/projects/${project.projectId}/events`)
      .auth(other.token, { type: 'bearer' })
      .expect(404);
    const second = await stream();
    await second.next();
    await http()
      .get(`/api/projects/${project.projectId}/events`)
      .auth(token, { type: 'bearer' })
      .expect(429);
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    const data = {
      projectId: project.projectId,
      actorId: owner.id,
      credentialId: Number(token.split('.')[0]),
      channel: 'web' as const,
      action: 'project.renamed',
      requestId: 'late-event',
    };
    try {
      await runner.manager.insert(AuditEvent, data);
      await db.manager.insert(AuditEvent, data);
      const high = await first.next();
      await runner.commitTransaction();
      const low = await first.next();
      expect(low.id).not.toBe(high.id);
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });
});
