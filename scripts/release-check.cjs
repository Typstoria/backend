/* Local P9 drill. Creates and drops only its own disposable databases; never restores over DATABASE_URL. */
require('dotenv').config({ quiet: true });
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DataSource } = require('typeorm');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const password = 'DisposableDrillPassword123!';

async function application(stage, folder) {
  assert(['seed', 'verify'].includes(stage), 'Unknown drill stage');
  assert(
    /^\/typstoria_drill_[a-z0-9_]+$/.test(new URL(process.env.DATABASE_URL).pathname),
    'Drill stages require a disposable database',
  );
  Object.assign(process.env, {
    NODE_ENV: 'test',
    PUBLIC_WEB_URL: 'http://localhost:5173',
    SWAGGER_ENABLED: 'true',
    MAIL_FROM: 'drill@example.test',
    MAILJET_API_KEY: 'not-used',
    MAILJET_SECRET_KEY: 'not-used',
    MCP_OAUTH_COOKIE_KEY: '',
    MCP_PUBLIC_ORIGIN: '',
    GOOGLE_CLIENT_ID: '',
    TRUST_PROXY: 'loopback',
    BLOB_STORAGE_PATH: path.join(folder, 'blobs'),
    GIT_STORAGE_PATH: path.join(folder, 'history'),
    COMPILE_WORK_PATH: path.join(folder, 'compile'),
    EDITOR_WORK_PATH: path.join(folder, 'editor'),
  });
  for (const key of Object.keys(process.env))
    if (key.startsWith('GITHUB_')) delete process.env[key];
  require('reflect-metadata');
  const { NestFactory } = require('@nestjs/core');
  const { AppModule } = require('../dist/app.module');
  const { configureApplication } = require('../dist/bootstrap/configure-application');
  const {
    User,
  } = require('../dist/modules/identity/infrastructure/persistence/entities/user.entity');
  const { SessionService } = require('../dist/modules/identity/application/session.service');
  const {
    PasswordHasher,
  } = require('../dist/modules/identity/infrastructure/password-hasher.service');
  const {
    CompileProcessor,
  } = require('../dist/modules/compilation/application/compile-processor.service');
  const {
    GitHistoryWriter,
  } = require('../dist/modules/history/application/git-history-writer.service');
  const { ExtractWorker } = require('../dist/modules/context/extract-worker.service');
  const app = await NestFactory.create(AppModule, {
    logger: false,
    bodyParser: false,
    abortOnError: false,
  });
  configureApplication(app);
  await app.listen(0, '127.0.0.1');
  const db = app.get(DataSource),
    base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  let token;
  const clientIps = new Map();
  const call = async (route, method = 'GET', body, bearer = token) => {
    const response = await fetch(base + '/api' + route, {
      method,
      headers: {
        ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
        'X-Forwarded-For': clientIps.get(bearer) ?? '198.18.0.250',
        ...(body !== undefined && !(body instanceof FormData)
          ? { 'Content-Type': 'application/json' }
          : {}),
        'Idempotency-Key': randomUUID(),
      },
      body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Drill request ${route} failed: ${response.status}`);
    return response;
  };
  const json = async (...args) => (await call(...args)).json();
  const createUser = async (suffix) => {
    const email = `drill-${suffix}@example.test`;
    const user = await db.manager.save(User, {
      email,
      normalizedEmail: email,
      emailVerifiedAt: new Date(),
      passwordHash: await app.get(PasswordHasher).hash(password),
    });
    const accessToken = (await app.get(SessionService).create(user, 'Disposable restore drill'))
      .accessToken;
    const clientIp = `198.18.0.${clientIps.size + 1}`;
    clientIps.set(accessToken, clientIp);
    return { user, token: accessToken, clientIp };
  };
  const fixturePath = path.join(path.dirname(folder), 'fixture.json');
  try {
    if (stage === 'seed') {
      token = (await createUser('owner')).token;
      const project = await json('/projects', 'POST', { title: 'Restore drill' });
      const prefix = `/projects/${project.projectId}`;
      const upload = new FormData();
      upload.append(
        'file',
        new globalThis.Blob(
          [
            Buffer.from(
              'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
              'base64',
            ),
          ],
          { type: 'image/png' },
        ),
        'pixel.png',
      );
      const resource = await json(prefix + '/uploads', 'POST', upload);
      const materialForm = new FormData();
      materialForm.append(
        'file',
        new globalThis.Blob(['Reference restored from backup'], { type: 'text/plain' }),
        'reference.txt',
      );
      const material = await json(prefix + '/material-versions', 'POST', materialForm);
      const source =
        '= Restore drill\n#import "@preview/release-fixture:0.1.0": greeting\n#greeting\nA preserved historical revision.\n#image("assets/pixel.png", width: 10pt)\n';
      const saved = await json(prefix + '/changes', 'POST', {
        baseRevisionId: project.revisionId,
        operations: [
          { type: 'updateText', fileId: project.mainFileId, content: source },
          { type: 'attachFile', uploadId: resource.uploadId, path: 'assets/pixel.png' },
          { type: 'updateContext', content: 'Context must survive a full system restore' },
          { type: 'attachMaterial', versionId: material.versionId },
        ],
      });
      await new ExtractWorker(
        db,
        app.get(require('../dist/modules/files/infrastructure/blob-storage').BlobStorage),
      ).process();
      const proposal = await json(prefix + '/proposals', 'POST', {
        baseRevisionId: saved.revisionId,
        summary: 'Retained draft',
        operations: [
          {
            type: 'updateText',
            fileId: project.mainFileId,
            content: source + 'Unaccepted candidate.\n',
          },
        ],
      });
      const template = await json(prefix + '/template-versions', 'POST', {
        revisionId: saved.revisionId,
        title: 'Independent restored template',
        includeContext: true,
      });
      const annotation = await json(prefix + '/annotations', 'POST', {
        revisionId: saved.revisionId,
        anchor: {
          fileId: project.mainFileId,
          start: 2,
          end: 9,
          quote: 'Restore',
          prefix: '= ',
          suffix: ' drill',
        },
        body: 'Retain this annotation',
      });
      const job = await json(prefix + '/compilations', 'POST', { revisionId: saved.revisionId });
      await app.get(CompileProcessor).process(job.id);
      assert.equal((await json(prefix + `/compilations/${job.id}`)).status, 'succeeded');
      const pdf = Buffer.from(
        await (await call(prefix + `/compilations/${job.id}/pdf`)).arrayBuffer(),
      );
      await app.get(GitHistoryWriter).process(project.projectId);
      const mappings = await db.query(
        'SELECT revision_id,commit_sha FROM git_revision_mappings WHERE project_id=$1 ORDER BY revision_id',
        [project.projectId],
      );
      assert(mappings.every((row) => row.commit_sha));
      const fixture = {
        projectId: project.projectId,
        mainFileId: project.mainFileId,
        initialRevisionId: project.revisionId,
        revisionId: saved.revisionId,
        proposalId: proposal.id,
        templateId: template.id,
        annotationId: annotation.id,
        materialId: material.versionId,
        jobId: job.id,
        pdfSha256: sha(pdf),
        source,
        mappings,
      };
      await fsp.writeFile(fixturePath, JSON.stringify(fixture, null, 2), { mode: 0o600 });
      await load(app, db, json, createUser);
      console.log('Seed, real compile, Git history and load checks passed');
    } else {
      const fixture = JSON.parse(await fsp.readFile(fixturePath, 'utf8'));
      const auth = await json('/auth/login', 'POST', {
        email: 'drill-owner@example.test',
        password,
      });
      token = auth.accessToken;
      const prefix = `/projects/${fixture.projectId}`;
      const state = await json(prefix + '/state');
      assert.equal(state.revision.id, fixture.revisionId);
      assert.equal(state.contextText, 'Context must survive a full system restore');
      const original = await call(
        prefix + `/files/${fixture.mainFileId}/download?revisionId=${fixture.revisionId}`,
      );
      assert.equal(await original.text(), fixture.source);
      const initial = await json(prefix + `/state?revisionId=${fixture.initialRevisionId}`);
      assert.equal(initial.tree.length, 1);
      const pdf = Buffer.from(
        await (await call(prefix + `/compilations/${fixture.jobId}/pdf`)).arrayBuffer(),
      );
      assert.equal(sha(pdf), fixture.pdfSha256);
      await json(prefix + `/proposals/${fixture.proposalId}`);
      const material = await json(prefix + `/materials/${fixture.materialId}`);
      assert.equal(material.status, 'ready');
      assert(material.chunks.some((chunk) => chunk.text.includes('Reference restored')));
      await json(`/templates/${fixture.templateId}`);
      const annotations = await json(prefix + '/annotations');
      assert(annotations.items.some((row) => row.id === fixture.annotationId));
      const {
        Blob,
      } = require('../dist/modules/files/infrastructure/persistence/entities/blob.entity');
      const { BlobStorage } = require('../dist/modules/files/infrastructure/blob-storage');
      const blobs = await db
        .getRepository(Blob)
        .createQueryBuilder('b')
        .addSelect('b.storageKey')
        .getMany();
      for (const blob of blobs) await app.get(BlobStorage).read(blob.ownerId, blob);
      await app.get(GitHistoryWriter).rebuild(fixture.projectId);
      const mappings = await db.query(
        'SELECT revision_id,commit_sha FROM git_revision_mappings WHERE project_id=$1 ORDER BY revision_id',
        [fixture.projectId],
      );
      assert.deepEqual(mappings, fixture.mappings);
      const job = await json(prefix + '/compilations', 'POST', { revisionId: fixture.revisionId });
      await app.get(CompileProcessor).process(job.id);
      assert.equal((await json(prefix + `/compilations/${job.id}`)).status, 'succeeded');
      const regenerated = Buffer.from(
        await (await call(prefix + `/compilations/${job.id}/pdf`)).arrayBuffer(),
      );
      assert.equal(sha(regenerated), fixture.pdfSha256);
      console.log(
        JSON.stringify({
          restored: true,
          verifiedBlobs: blobs.length,
          gitCommits: mappings.length,
          checks: [
            'password login',
            'private state',
            'historical revisions',
            'source/resource hashes',
            'stored PDF hash',
            'candidate proposal',
            'material extraction',
            'annotation',
            'template',
            'Git rebuild same SHAs',
            'fresh sandbox compile same PDF SHA',
            'sealed package restored after original catalog removal',
          ],
        }),
      );
    }
  } finally {
    await app.close();
  }
}

async function load(app, db, json, createUser) {
  const {
    CompileProcessor,
  } = require('../dist/modules/compilation/application/compile-processor.service');
  const twentyPages = Array.from(
    { length: 20 },
    (_, i) => `= Page ${i + 1}\nRepresentative text.\n${i < 19 ? '#pagebreak()' : ''}`,
  ).join('\n');
  const users = [];
  for (let i = 0; i < 10; i++) {
    const who = await createUser(String(i));
    const project = await json('/projects', 'POST', { title: `Load ${i}` }, who.token);
    const saved = await json(
      `/projects/${project.projectId}/changes`,
      'POST',
      {
        baseRevisionId: project.revisionId,
        operations: [{ type: 'updateText', fileId: project.mainFileId, content: twentyPages }],
      },
      who.token,
    );
    users.push({ ...who, ...project, revisionId: saved.revisionId });
  }
  const duration = Number(process.env.TYPSTORIA_SOAK_SECONDS ?? 0);
  if (duration > 0) return soak(app, db, json, users, duration);
  const queueMs = [],
    jobs = [];
  for (const user of users.slice(0, 2)) {
    const start = performance.now();
    const job = await json(
      `/projects/${user.projectId}/compilations`,
      'POST',
      { revisionId: user.revisionId },
      user.token,
    );
    queueMs.push(performance.now() - start);
    jobs.push(job);
  }
  const startCompile = performance.now();
  const compileMs = [];
  const compiling = Promise.all(
    jobs.map(async (job) => {
      const started = performance.now();
      await app.get(CompileProcessor).process(job.id);
      compileMs.push(Math.round(performance.now() - started));
    }),
  );
  let observedTwoRunning = false;
  for (let i = 0; i < 200; i++) {
    const [{ count }] = await db.query("SELECT count(*) FROM compile_jobs WHERE status='running'");
    if (Number(count) === 2) {
      observedTwoRunning = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const latency = [];
  await Promise.all(
    users.map(async (user) => {
      for (let round = 0; round < 6; round++) {
        const start = performance.now();
        if (round % 2 === 0)
          await json(`/projects/${user.projectId}/state`, 'GET', undefined, user.token);
        else {
          const saved = await json(
            `/projects/${user.projectId}/changes`,
            'POST',
            {
              baseRevisionId: user.revisionId,
              operations: [{ type: 'updateContext', content: `Round ${round}` }],
            },
            user.token,
          );
          user.revisionId = saved.revisionId;
        }
        latency.push(performance.now() - start);
      }
    }),
  );
  await compiling;
  const compilationWallMs = performance.now() - startCompile;
  for (let i = 0; i < jobs.length; i++)
    assert.equal(
      (
        await json(
          `/projects/${users[i].projectId}/compilations/${jobs[i].id}`,
          'GET',
          undefined,
          users[i].token,
        )
      ).status,
      'succeeded',
    );
  latency.sort((a, b) => a - b);
  const p95 = latency[Math.ceil(latency.length * 0.95) - 1];
  const summary = {
    activeUsers: 10,
    requests: latency.length,
    observedTwoRunning,
    crudP95Ms: Math.round(p95),
    crudTargetMet: p95 < 500,
    compileMs,
    queueAcceptanceMs: queueMs.map(Math.round),
    twoTwentyPageCompilesWallMs: Math.round(compilationWallMs),
    node: process.version,
    cpu: os.cpus()[0]?.model,
    logicalCpus: os.cpus().length,
    totalMemoryMiB: Math.round(os.totalmem() / 1048576),
  };
  await fsp.writeFile(
    path.join(path.dirname(process.env.BLOB_STORAGE_PATH), '..', 'load.json'),
    JSON.stringify(summary, null, 2),
    { mode: 0o600 },
  );
  assert(observedTwoRunning, 'Did not observe two concurrent compiles');
}

async function soak(app, db, json, users, seconds) {
  const {
    CompileProcessor,
  } = require('../dist/modules/compilation/application/compile-processor.service');
  const started = performance.now(),
    until = Date.now() + seconds * 1000,
    latency = [],
    compileMs = [],
    queueMs = [],
    errors = [],
    streams = [];
  let events = 0,
    observedTwoRunning = false,
    stop = false,
    compilers = Promise.resolve();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    for (const user of users) {
      const abort = new AbortController();
      const response = await fetch(
        `http://127.0.0.1:${app.getHttpServer().address().port}/api/projects/${user.projectId}/events`,
        {
          headers: { Authorization: 'Bearer ' + user.token, 'X-Forwarded-For': user.clientIp },
          signal: abort.signal,
        },
      );
      assert.equal(response.status, 200);
      const reader = response.body.getReader();
      const pump = (async () => {
        let pending = '';
        for (;;) {
          const result = await reader.read();
          if (result.done) break;
          pending += new TextDecoder().decode(result.value);
          let boundary;
          while ((boundary = pending.indexOf('\n\n')) >= 0) {
            const part = pending.slice(0, boundary);
            pending = pending.slice(boundary + 2);
            const match = /^data: (.+)$/m.exec(part);
            if (match) {
              assert.equal(JSON.parse(match[1]).projectId, user.projectId);
              events++;
            }
          }
        }
      })().catch((error) => {
        if (!abort.signal.aborted) errors.push(error.message);
      });
      streams.push({ reader, abort, pump });
    }
    compilers = (async () => {
      while (!stop && Date.now() < until) {
        const jobs = [];
        for (const user of users.slice(0, 2)) {
          const queued = performance.now();
          jobs.push(
            await json(
              `/projects/${user.projectId}/compilations`,
              'POST',
              { revisionId: user.revisionId },
              user.token,
            ),
          );
          queueMs.push(performance.now() - queued);
        }
        const compiling = Promise.all(
          jobs.map(async (job) => {
            const time = performance.now();
            await app.get(CompileProcessor).process(job.id);
            compileMs.push(Math.round(performance.now() - time));
          }),
        );
        for (let i = 0; i < 100 && !observedTwoRunning; i++) {
          const [{ count }] = await db.query(
            "SELECT count(*) FROM compile_jobs WHERE status='running'",
          );
          if (Number(count) === 2) {
            observedTwoRunning = true;
            break;
          }
          await sleep(5);
        }
        await compiling;
        for (let i = 0; i < jobs.length; i++)
          assert.equal(
            (
              await json(
                `/projects/${users[i].projectId}/compilations/${jobs[i].id}`,
                'GET',
                undefined,
                users[i].token,
              )
            ).status,
            'succeeded',
          );
      }
    })().catch((error) => {
      errors.push(error.message);
      stop = true;
    });
    await Promise.all(
      users.map(async (user, index) => {
        await sleep(index * 40);
        let round = 0;
        while (!stop && Date.now() < until) {
          const start = performance.now();
          if (round++ % 2 === 0)
            await json(`/projects/${user.projectId}/state`, 'GET', undefined, user.token);
          else {
            const saved = await json(
              `/projects/${user.projectId}/changes`,
              'POST',
              {
                baseRevisionId: user.revisionId,
                operations: [{ type: 'updateContext', content: `Soak round ${round}` }],
              },
              user.token,
            );
            user.revisionId = saved.revisionId;
          }
          latency.push(performance.now() - start);
          await sleep(500);
        }
      }),
    );
    await compilers;
  } finally {
    stop = true;
    await compilers;
    for (const stream of streams) {
      stream.abort.abort();
      await stream.reader.cancel().catch(() => undefined);
    }
    await Promise.all(streams.map((s) => s.pump));
  }
  latency.sort((a, b) => a - b);
  const p95 = latency[Math.ceil(latency.length * 0.95) - 1];
  const summary = {
    activeUsers: 10,
    requests: latency.length,
    durationMs: Math.round(performance.now() - started),
    thinkTimeMs: 500,
    eventStreams: streams.length,
    events,
    errors,
    observedTwoRunning,
    crudP95Ms: Math.round(p95),
    crudTargetMet: p95 < 500,
    compileMs,
    queueAcceptanceMs: queueMs.map(Math.round),
    node: process.version,
    cpu: os.cpus()[0]?.model,
    logicalCpus: os.cpus().length,
    totalMemoryMiB: Math.round(os.totalmem() / 1048576),
  };
  await fsp.writeFile(
    path.join(path.dirname(process.env.BLOB_STORAGE_PATH), '..', 'load.json'),
    JSON.stringify(summary, null, 2) + '\n',
    { mode: 0o600 },
  );
  assert.equal(errors.length, 0);
  assert(observedTwoRunning);
  assert(events > users.length);
}

async function main() {
  if (process.argv[2] === '--stage') return application(process.argv[3], process.argv[4]);
  assert(
    process.argv
      .slice(2)
      .every(
        (arg) => arg === '--host-tools' || /^--soak-seconds=(?:[1-9]\d?|[12]\d{2}|300)$/.test(arg),
      ),
    'Use --host-tools and/or --soak-seconds=1..300',
  );
  const soakSeconds = Number(
    process.argv.find((arg) => arg.startsWith('--soak-seconds='))?.split('=')[1] ?? 0,
  );
  const primary = new URL(process.env.DATABASE_URL);
  const suffix = Date.now().toString(36) + '_' + randomUUID().slice(0, 8);
  const names = [`typstoria_drill_${suffix}`, `typstoria_drill_${suffix}_restored`];
  const adminUrl = new URL(primary);
  adminUrl.pathname = '/postgres';
  const admin = new DataSource({ type: 'postgres', url: adminUrl.href, extra: { max: 1 } });
  const folder = path.resolve('.local', `p9-drill-${suffix}`);
  await fsp.mkdir(folder, { mode: 0o700, recursive: true });
  const created = [];
  const hostTools = process.argv.includes('--host-tools');
  function restoreDatabase(dbName, input) {
    const user = decodeURIComponent(primary.username);
    const args = ['--exit-on-error', '--no-owner', '-U', user, '-d', dbName];
    const env = {
      ...process.env,
      PGHOST: primary.hostname,
      PGPORT: primary.port || '5432',
      PGUSER: user,
      PGPASSWORD: decodeURIComponent(primary.password),
      PGDATABASE: dbName,
    };
    const log = fs.openSync(path.join(folder, 'postgres.log'), 'a', 0o600);
    const result = spawnSync(
      hostTools ? 'pg_restore' : 'docker',
      hostTools ? args : ['compose', 'exec', '-T', 'db', 'pg_restore', ...args],
      { env, stdio: [input, log, log] },
    );
    fs.closeSync(log);
    if (result.status !== 0) throw new Error('PostgreSQL dump/restore failed');
  }
  function stage(name, dbName, dir) {
    const url = new URL(primary);
    url.pathname = '/' + dbName;
    const fd = fs.openSync(path.join(folder, name + '.log'), 'w', 0o600);
    const result = spawnSync(process.execPath, [__filename, '--stage', name, dir], {
      env: {
        ...process.env,
        DATABASE_URL: url.href,
        TYPSTORIA_SOAK_SECONDS: String(soakSeconds),
        TYPST_CATALOG_PATH:
          name === 'seed' ? path.join(folder, 'catalog') : path.join(dir, 'catalog'),
      },
      stdio: ['ignore', fd, fd],
    });
    fs.closeSync(fd);
    if (result.status !== 0)
      throw new Error(
        `${name} check failed (${result.status ?? result.signal ?? result.error?.code}); see private drill log`,
      );
  }
  await admin.initialize();
  try {
    for (const name of names) {
      assert(/^typstoria_drill_[a-z0-9_]+$/.test(name));
      assert.notEqual(name, decodeURIComponent(primary.pathname.slice(1)));
      await admin.query(`CREATE DATABASE "${name}"`);
      created.push(name);
    }
    const dbUrl = new URL(primary);
    dbUrl.pathname = '/' + names[0];
    process.env.DATABASE_URL = dbUrl.href;
    const ds = require('../dist/infrastructure/database/data-source').default;
    await ds.initialize();
    try {
      await ds.runMigrations();
    } finally {
      await ds.destroy();
    }
    const seed = path.join(folder, 'seed'),
      restored = path.join(folder, 'restored');
    await fsp.mkdir(seed, { mode: 0o700 });
    await fsp.mkdir(restored, { mode: 0o700 });

    const catalogDirectory = path.join(folder, 'catalog'),
      pkg = path.join(catalogDirectory, 'packages', 'preview', 'release-fixture', '0.1.0');
    await fsp.mkdir(pkg, { recursive: true });
    await fsp.writeFile(
      path.join(pkg, 'typst.toml'),
      '[package]\nname = "release-fixture"\nversion = "0.1.0"\nentrypoint = "lib.typ"\nauthors = ["Tests"]\nlicense = "MIT"\ndescription = "Restore fixture"\n',
    );
    await fsp.writeFile(path.join(pkg, 'lib.typ'), '#let greeting = [Restored sealed package]');
    await require('../dist/modules/compilation/infrastructure/typst-catalog').sealCatalog(
      catalogDirectory,
    );
    stage('seed', names[0], seed);

    const backup = path.join(folder, 'system-backup');
    const backupLog = fs.openSync(path.join(folder, 'backup.log'), 'w', 0o600);
    const backupResult = spawnSync(
      process.execPath,
      ['dist/cli/system-backup.js', backup, ...(hostTools ? [] : ['--docker'])],
      {
        env: {
          ...process.env,
          DATABASE_URL: dbUrl.href,
          BLOB_STORAGE_PATH: path.join(seed, 'blobs'),
          GIT_STORAGE_PATH: path.join(seed, 'history'),
          COMPILE_WORK_PATH: path.join(seed, 'compile'),
          EDITOR_WORK_PATH: path.join(seed, 'editor'),
          TYPST_CATALOG_PATH: catalogDirectory,
        },
        stdio: ['ignore', backupLog, backupLog],
      },
    );
    fs.closeSync(backupLog);
    if (backupResult.status !== 0)
      throw new Error('System backup CLI failed; see private drill log');
    const dump = path.join(backup, 'database.dump');
    const backupManifest = JSON.parse(
      await fsp.readFile(path.join(backup, 'manifest.json'), 'utf8'),
    );
    assert.equal(sha(await fsp.readFile(dump)), backupManifest.dumpSha256);
    await fsp.cp(path.join(backup, 'blobs'), path.join(restored, 'blobs'), {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
    assert(backupManifest.catalogSha256);
    await fsp.cp(path.join(backup, 'catalog'), path.join(restored, 'catalog'), {
      recursive: true,
      force: false,
      errorOnExist: true,
    });
    await fsp.rm(catalogDirectory, { recursive: true });
    const input = fs.openSync(dump, 'r');
    try {
      restoreDatabase(names[1], input);
    } finally {
      fs.closeSync(input);
    }
    stage('verify', names[1], restored);
    const loadReport = JSON.parse(await fsp.readFile(path.join(folder, 'load.json'), 'utf8'));
    const report = {
      passed: loadReport.crudTargetMet,
      restorePassed: true,
      loadTargetsPassed: loadReport.crudTargetMet,
      at: new Date().toISOString(),
      dumpSha256: sha(await fsp.readFile(dump)),
      mode: hostTools ? 'host-postgres-tools' : 'compose-db-tools',
      load: loadReport,
    };
    await fsp.writeFile(path.join(folder, 'report.json'), JSON.stringify(report, null, 2) + '\n', {
      mode: 0o600,
    });
    console.log(JSON.stringify({ report: path.join(folder, 'report.json'), ...report }, null, 2));
    if (!report.passed) process.exitCode = 1;
  } finally {
    for (const name of created) {
      await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()',
        [name],
      );
      await admin.query(`DROP DATABASE "${name}"`);
    }
    await admin.destroy();
  }
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
