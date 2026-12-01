import { createHash, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { z } from 'zod';
import { AppConfigService } from '../../config/app-config.service';
import type { ArchiveEntry } from '../transfer/zip';
import { GithubError, githubId } from './github-policy';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const remoteId = z
  .union([z.number().int().positive().safe(), z.string().regex(/^[1-9]\d{0,18}$/)])
  .transform(githubId);
const repositorySchema = z.object({
  id: remoteId,
  node_id: z.string().min(1).max(200),
  full_name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  private: z.boolean(),
  default_branch: z.string(),
  permissions: z.object({ push: z.boolean().optional(), admin: z.boolean().optional() }).optional(),
});
export type GithubRepository = z.infer<typeof repositorySchema>;
export interface GithubTokens {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  refresh_token_expires_in?: number;
}
const tokens = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().optional(),
  expires_in: z.number().positive().optional(),
  refresh_token_expires_in: z.number().positive().optional(),
});
export const gitBlobSha = (bytes: Buffer) =>
  createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

@Injectable()
export class GithubApi {
  constructor(private readonly config: AppConfigService) {}
  settings() {
    const settings = this.config.github;
    if (!settings)
      throw new ServiceUnavailableException({
        code: 'GITHUB_NOT_CONFIGURED',
        message:
          'Configure the GitHub App, OAuth credentials, token encryption key and webhook secret',
      });
    return settings;
  }
  get callbackUrl(): string {
    return new URL('/integrations/github/callback', this.config.publicWebUrl).href;
  }
  async exchange(code: string): Promise<GithubTokens> {
    const c = this.settings();
    const result = await this.request(
      'https://github.com/login/oauth/access_token',
      undefined,
      'POST',
      {
        client_id: c.clientId,
        client_secret: c.clientSecret,
        code,
        redirect_uri: this.callbackUrl,
      },
    );
    const parsed = tokens.safeParse(result);
    if (!parsed.success) throw new GithubError('GITHUB_AUTH_REVOKED');
    return parsed.data;
  }
  async refresh(refreshToken: string): Promise<GithubTokens> {
    const c = this.settings();
    const result = await this.request(
      'https://github.com/login/oauth/access_token',
      undefined,
      'POST',
      {
        client_id: c.clientId,
        client_secret: c.clientSecret,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      },
    );
    const parsed = tokens.safeParse(result);
    if (!parsed.success) throw new GithubError('GITHUB_AUTH_REVOKED');
    return parsed.data;
  }
  async revoke(token: string) {
    const c = this.settings();
    await this.request(
      `https://api.github.com/applications/${encodeURIComponent(c.clientId)}/token`,
      undefined,
      'DELETE',
      { access_token: token },
      'Basic ' + Buffer.from(`${c.clientId}:${c.clientSecret}`).toString('base64'),
    );
  }
  async user(token: string) {
    return z
      .object({ id: remoteId, login: z.string().max(100) })
      .parse(await this.rest('/user', token));
  }
  async verifyInstallation(token: string, installationId: string) {
    const expected = this.settings().appId;
    let found = false;
    for (let page = 1; page <= 10; page++) {
      const response = z
        .object({
          installations: z.array(
            z.object({ id: remoteId, app_id: remoteId, suspended_at: z.string().nullable() }),
          ),
        })
        .parse(await this.rest(`/user/installations?per_page=100&page=${page}`, token));
      const installation = response.installations.find(
        (i) => i.id === installationId && i.app_id === expected && i.suspended_at === null,
      );
      if (installation) {
        found = true;
        break;
      }
      if (response.installations.length < 100) break;
    }
    if (!found) throw new GithubError('GITHUB_INSTALLATION_NOT_ACCESSIBLE');
  }
  async repositories(token: string, installationId: string, page: number) {
    const result = z
      .object({ repositories: z.array(repositorySchema) })
      .parse(
        await this.rest(
          `/user/installations/${installationId}/repositories?per_page=100&page=${page}`,
          token,
        ),
      );
    return result.repositories;
  }
  async branches(token: string, repository: string, page: number) {
    return z
      .array(z.object({ name: z.string().min(1) }))
      .parse(await this.rest(`/repos/${repository}/branches?per_page=100&page=${page}`, token))
      .map((branch) => branch.name);
  }
  async repository(token: string, installationId: string, id: string): Promise<GithubRepository> {
    // Installation membership and the user's own write permission are independent checks.
    const installationToken = await this.installationToken(installationId, id);
    const appRepo = repositorySchema.parse(
      await this.rest(`/repositories/${id}`, installationToken),
    );
    const userRepo = repositorySchema.parse(await this.rest(`/repositories/${id}`, token));
    if (
      appRepo.id !== id ||
      userRepo.id !== id ||
      (!userRepo.permissions?.push && !userRepo.permissions?.admin)
    )
      throw new GithubError('GITHUB_PERMISSION_DENIED');
    if (userRepo.full_name.split('/').some((part) => part === '.' || part === '..'))
      throw new GithubError('GITHUB_PERMISSION_DENIED');
    return userRepo;
  }
  async installationToken(installationId: string, repositoryId: string): Promise<string> {
    const c = this.settings();
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const input = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 60, exp: now + 540, iss: c.appId })}`;
    const key = await readFile(c.privateKeyPath);
    const jwt = input + '.' + sign('RSA-SHA256', Buffer.from(input), key).toString('base64url');
    const response = z.object({ token: z.string().min(1) }).parse(
      await this.rest(`/app/installations/${installationId}/access_tokens`, jwt, 'POST', {
        repository_ids: [Number(repositoryId)],
        permissions: { contents: 'write', metadata: 'read' },
      }),
    );
    return response.token;
  }
  async head(token: string, repository: string, branch: string): Promise<string | null> {
    const result = await this.rest(
      `/repos/${repository}/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`,
      token,
      'GET',
      undefined,
      true,
    );
    if (result === null) return null;
    return z.object({ object: z.object({ sha }) }).parse(result).object.sha;
  }
  async projectTree(
    token: string,
    repository: string,
    commit: string,
    path: string,
    signal?: AbortSignal,
  ) {
    const root = z
      .object({ tree: z.object({ sha }) })
      .parse(
        await this.rest(
          `/repos/${repository}/git/commits/${commit}`,
          token,
          'GET',
          undefined,
          false,
          signal,
        ),
      ).tree.sha;
    const entries = z
      .object({
        tree: z.array(z.object({ path: z.string(), sha, type: z.string() })),
        truncated: z.literal(false),
      })
      .parse(
        await this.rest(
          `/repos/${repository}/git/trees/${root}`,
          token,
          'GET',
          undefined,
          false,
          signal,
        ),
      ).tree;
    return { root, entry: entries.find((entry) => entry.path === path) };
  }
  async commit(
    token: string,
    repository: string,
    entries: readonly ArchiveEntry[],
    parent: string | null,
    message: string,
    date: string,
    known: ReadonlySet<string>,
    signal?: AbortSignal,
    destination?: { path: string; baseTree: string },
  ): Promise<string> {
    const unique = new Map<string, Buffer>();
    for (const entry of entries) {
      const hash = gitBlobSha(entry.bytes);
      if (!known.has(hash)) unique.set(hash, entry.bytes);
    }
    const changed = [...unique.entries()];
    for (let offset = 0; offset < changed.length; offset += 4)
      await Promise.all(
        changed.slice(offset, offset + 4).map(async ([hash, bytes]) => {
          const result = z
            .object({ sha })
            .parse(
              await this.rest(
                `/repos/${repository}/git/blobs`,
                token,
                'POST',
                { encoding: 'base64', content: bytes.toString('base64') },
                false,
                signal,
              ),
            );
          if (result.sha !== hash) throw new GithubError('GITHUB_CONTENT_MISMATCH');
        }),
      );
    const tree = z.object({ sha }).parse(
      await this.rest(
        `/repos/${repository}/git/trees`,
        token,
        'POST',
        {
          tree: entries.map((entry) => ({
            path: entry.path,
            mode: '100644',
            type: 'blob',
            sha: gitBlobSha(entry.bytes),
          })),
        },
        false,
        signal,
      ),
    );
    const root = destination
      ? z.object({ sha }).parse(
          await this.rest(
            `/repos/${repository}/git/trees`,
            token,
            'POST',
            {
              base_tree: destination.baseTree,
              tree: [{ path: destination.path, mode: '040000', type: 'tree', sha: tree.sha }],
            },
            false,
            signal,
          ),
        )
      : tree;
    const author = { name: 'Typstoria', email: 'backup@typstoria.invalid', date };
    return z
      .object({ sha })
      .parse(
        await this.rest(
          `/repos/${repository}/git/commits`,
          token,
          'POST',
          { tree: root.sha, message, parents: parent ? [parent] : [], author, committer: author },
          false,
          signal,
        ),
      ).sha;
  }
  async advance(
    token: string,
    repositoryNodeId: string,
    branch: string,
    before: string | null,
    after: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const result = (await this.request(
      'https://api.github.com/graphql',
      token,
      'POST',
      {
        query:
          'mutation BackupRef($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }',
        variables: {
          input: {
            repositoryId: repositoryNodeId,
            refUpdates: [
              {
                name: `refs/heads/${branch}`,
                beforeOid: before ?? '0'.repeat(40),
                afterOid: after,
                force: false,
              },
            ],
            clientMutationId: after,
          },
        },
      },
      undefined,
      false,
      signal,
    )) as { errors?: { type?: string }[] };
    if (result.errors?.length) {
      if (result.errors.some((e) => e.type === 'RATE_LIMITED'))
        throw new GithubError('GITHUB_RATE_LIMIT', true);
      if (result.errors.some((e) => e.type === 'FORBIDDEN'))
        throw new GithubError('GITHUB_PERMISSION_DENIED');
      throw new GithubError('REMOTE_DIVERGED');
    }
  }
  private rest(
    path: string,
    token: string,
    method = 'GET',
    body?: unknown,
    allow404 = false,
    signal?: AbortSignal,
  ) {
    return this.request(
      'https://api.github.com' + path,
      token,
      method,
      body,
      undefined,
      allow404,
      signal,
    );
  }
  private async request(
    url: string,
    token: string | undefined,
    method = 'GET',
    body?: unknown,
    basic?: string,
    allow404 = false,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!['https://api.github.com', 'https://github.com'].includes(new URL(url).origin))
      throw new GithubError('GITHUB_PERMISSION_DENIED');
    try {
      const response = await fetch(url, {
        method,
        headers: {
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2026-03-10',
          'User-Agent': 'Typstoria-backup',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(basic ? { Authorization: basic } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
          : AbortSignal.timeout(15000),
      });
      if (response.status === 404 && allow404) return null;
      if (!response.ok) {
        if (response.status === 429 || response.headers.get('x-ratelimit-remaining') === '0')
          throw new GithubError('GITHUB_RATE_LIMIT', true);
        if (response.status >= 500) throw new GithubError('GITHUB_UNAVAILABLE', true);
        if (response.status === 401) throw new GithubError('GITHUB_AUTH_REVOKED');
        if (response.status === 409) throw new GithubError('GITHUB_REPOSITORY_EMPTY');
        if (response.status === 422) throw new GithubError('REMOTE_DIVERGED');
        throw new GithubError('GITHUB_PERMISSION_DENIED');
      }
      if (response.status === 204) return null;
      const reader = response.body?.getReader();
      if (!reader) throw new GithubError('GITHUB_UNAVAILABLE', true);
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.length;
        if (size > 4 * 1024 * 1024) {
          await reader.cancel();
          throw new GithubError('GITHUB_RESPONSE_LIMIT');
        }
        chunks.push(next.value);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    } catch (error) {
      if (error instanceof GithubError) throw error;
      throw new GithubError('GITHUB_UNAVAILABLE', true);
    }
  }
}
