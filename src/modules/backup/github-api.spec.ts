import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AppConfigService } from '../../config/app-config.service';
import { GithubApi, gitBlobSha } from './github-api';
import { FakeGithub } from '../../../test/fixtures/github';

describe('GitHub transport contract', () => {
  let root: string,
    api: GithubApi,
    remote: FakeGithub,
    publicKey: ReturnType<typeof generateKeyPairSync>['publicKey'];
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'github-contract-'));
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    publicKey = pair.publicKey;
    const path = join(root, 'app.pem');
    await writeFile(path, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), {
      mode: 0o600,
    });
    api = new GithubApi({
      github: {
        appId: '1',
        slug: 'test',
        clientId: 'client',
        clientSecret: 'secret',
        privateKeyPath: path,
        encryptionKey: Buffer.alloc(32).toString('base64url'),
        webhookSecret: 'x'.repeat(32),
      },
    } as AppConfigService);
  });
  beforeEach(() => {
    remote = new FakeGithub();
    jest.spyOn(globalThis, 'fetch').mockImplementation(remote.fetch);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });
  it('signs a short-lived App JWT and limits installation tokens to the selected repository and contents permission', async () => {
    expect(await api.installationToken('100', '5000000000')).toBe('ghs-installation-token');
    const request = remote.requests[0]!;
    const jwt = request.authorization.slice(7),
      parts = jwt.split('.');
    expect(
      verify(
        'RSA-SHA256',
        Buffer.from(parts.slice(0, 2).join('.')),
        publicKey,
        Buffer.from(parts[2]!, 'base64url'),
      ),
    ).toBe(true);
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString()) as {
      iat: number;
      exp: number;
      iss: string;
    };
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(600);
    expect(payload.iss).toBe('1');
    expect(request.body).toEqual({
      repository_ids: [5000000000],
      permissions: { contents: 'write', metadata: 'read' },
    });
    expect(request.url).not.toContain(jwt);
  });
  it('uploads binary Git blobs, builds a complete tree and compares the exact remote head without force', async () => {
    const bytes = Buffer.from([0, 255, 1, 2]),
      entries = [{ path: 'assets/binary.png', bytes }];
    const commit = await api.commit(
      'install',
      'owner/backup',
      entries,
      null,
      'backup\n',
      '2026-11-23T00:00:00Z',
      new Set(),
    );
    await api.advance('install', 'R_backup', 'typstoria/document', null, commit);
    expect(remote.contents(commit).get(entries[0]!.path)).toEqual(bytes);
    const change = remote.requests.at(-1)!.body.variables as { input: { refUpdates: unknown[] } };
    expect(change.input.refUpdates).toEqual([
      {
        name: 'refs/heads/typstoria/document',
        beforeOid: '0'.repeat(40),
        afterOid: commit,
        force: false,
      },
    ]);
    const count = remote.blobUploads;
    await api.commit(
      'install',
      'owner/backup',
      entries,
      commit,
      'next\n',
      '2026-11-23T00:00:00Z',
      new Set([gitBlobSha(bytes)]),
    );
    expect(remote.blobUploads).toBe(count);
  });
  it('sanitizes network failures instead of exposing provider tokens or response bodies', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('private-token-in-provider-failure'));
    await expect(
      api.head('private-token', 'owner/backup', 'typstoria/document'),
    ).rejects.toMatchObject({ code: 'GITHUB_UNAVAILABLE', retryable: true });
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('private body', { status: 429 }));
    await expect(
      api.head('private-token', 'owner/backup', 'typstoria/document'),
    ).rejects.toMatchObject({ code: 'GITHUB_RATE_LIMIT', retryable: true });
  });
});
