import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { DataSource, type EntityManager, In } from 'typeorm';
import type { UserActor } from '../../common/actor/actor';
import { requireWeb } from '../../common/actor/access-policy';
import { AuditEvent } from '../audit/infrastructure/persistence/entities/audit-event.entity';
import { GithubConnection, BackupTarget } from './backup.entities';
import { GithubApi, type GithubTokens } from './github-api';
import { decryptSecret, encryptSecret, GithubError, githubId } from './github-policy';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

@Injectable()
export class GithubConnections {
  constructor(
    private readonly db: DataSource,
    private readonly github: GithubApi,
  ) {}
  async start(actor: UserActor) {
    requireWeb(actor);
    const settings = this.github.settings(),
      state = randomBytes(32).toString('base64url');
    await this.db.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `github:${actor.userId}`,
      ]);
      let row = await manager.findOneBy(GithubConnection, { ownerId: actor.userId });
      row ??= manager.create(GithubConnection, { ownerId: actor.userId, connected: false });
      row.version = (row.version ?? 0) + 1;
      Object.assign(row, {
        stateHash: digest(state),
        stateSessionId: actor.credentialId,
        stateExpiresAt: new Date(Date.now() + 600000),
      });
      await manager.save(GithubConnection, row);
    });
    const query = new URLSearchParams({
      client_id: settings.clientId,
      state,
      redirect_uri: this.github.callbackUrl,
    });
    return {
      installUrl: `https://github.com/apps/${encodeURIComponent(settings.slug)}/installations/new?state=${state}`,
      authorizeUrl: `https://github.com/login/oauth/authorize?${query}`,
      state,
      expiresAt: new Date(Date.now() + 600000).toISOString(),
    };
  }
  async connect(
    actor: UserActor,
    input: { code: string; state: string; installationId: string },
    requestId: string,
  ) {
    requireWeb(actor);
    const settings = this.github.settings();
    const version = await this.db.transaction(async (manager) => {
      const row = await manager
        .getRepository(GithubConnection)
        .createQueryBuilder('connection')
        .addSelect('connection.stateHash')
        .where('connection.ownerId=:owner', { owner: actor.userId })
        .setLock('pessimistic_write')
        .getOne();
      if (
        !row ||
        row.stateSessionId !== actor.credentialId ||
        !row.stateHash ||
        row.stateHash !== digest(input.state) ||
        !row.stateExpiresAt ||
        row.stateExpiresAt.getTime() <= Date.now()
      )
        throw new BadRequestException({
          code: 'GITHUB_STATE_INVALID',
          message: 'Start a new authorization from the same web session',
        });
      await manager.update(
        GithubConnection,
        { ownerId: actor.userId },
        { stateHash: null, stateSessionId: null, stateExpiresAt: null },
      );
      return row.version;
    });
    try {
      const tokens = await this.github.exchange(input.code);
      const user = await this.github.user(tokens.access_token);
      await this.github.verifyInstallation(tokens.access_token, input.installationId);
      await this.db.transaction(async (manager) => {
        const saved = await manager.update(
          GithubConnection,
          { ownerId: actor.userId, version },
          {
            connected: true,
            installationId: input.installationId,
            githubUserId: user.id,
            login: user.login,
            ...this.encryptedTokens(tokens, settings.encryptionKey),
          },
        );
        if (saved.affected !== 1)
          throw new BadRequestException({
            code: 'GITHUB_AUTH_CANCELLED',
            message: 'Authorization was cancelled or replaced',
          });
        await manager.update(BackupTarget, { ownerId: actor.userId }, { enabled: false });
        await this.audit(manager, actor, 'github.connected', requestId);
      });
      return this.get(actor);
    } catch (error) {
      throw this.httpError(error);
    }
  }
  async get(actor: UserActor) {
    requireWeb(actor);
    const row = await this.db.manager.findOneBy(GithubConnection, { ownerId: actor.userId });
    return {
      configured: !!this.safeSettings(),
      connected: row?.connected ?? false,
      installationId: row?.connected ? row.installationId : null,
      login: row?.connected ? row.login : null,
    };
  }
  async repositories(actor: UserActor, page: number) {
    requireWeb(actor);
    try {
      const { connection, token } = await this.credentials(actor.userId);
      const items = await this.github.repositories(token, connection.installationId!, page);
      return {
        items: items
          .filter((repo) => repo.permissions?.push || repo.permissions?.admin)
          .map((repo) => ({
            id: repo.id,
            name: repo.full_name,
            private: repo.private,
            defaultBranch: repo.default_branch,
          })),
        nextPage: items.length === 100 && page < 10 ? page + 1 : null,
      };
    } catch (error) {
      throw this.httpError(error);
    }
  }
  async branches(actor: UserActor, repositoryId: string, page: number) {
    requireWeb(actor);
    if (!/^[1-9]\d{0,18}$/.test(repositoryId) || !Number.isSafeInteger(Number(repositoryId)))
      throw new BadRequestException('Invalid repository ID');
    try {
      const { connection, token } = await this.credentials(actor.userId);
      const repository = await this.github.repository(
        token,
        connection.installationId!,
        repositoryId,
      );
      const items = await this.github.branches(token, repository.full_name, page);
      return { items, nextPage: items.length === 100 && page < 10 ? page + 1 : null };
    } catch (error) {
      throw this.httpError(error);
    }
  }
  async disconnect(actor: UserActor, requestId: string) {
    requireWeb(actor);
    const row = await this.secretRow(this.db.manager, actor.userId);
    await this.deactivate(actor.userId);
    await this.db.manager.insert(AuditEvent, {
      projectId: null,
      actorId: actor.userId,
      credentialId: actor.credentialId,
      channel: actor.channel,
      action: 'github.disconnected',
      requestId,
    });
    if (row?.accessToken) {
      try {
        await this.github.revoke(
          decryptSecret(row.accessToken, this.github.settings().encryptionKey),
        );
      } catch {
        /* Local revocation is authoritative even if GitHub is unavailable. */
      }
    }
  }
  async credentials(ownerId: number) {
    const settings = this.github.settings();
    let row = await this.secretRow(this.db.manager, ownerId);
    if (!row?.connected || !row.installationId || !row.accessToken)
      throw new GithubError('GITHUB_AUTH_REVOKED');
    let token: string;
    try {
      token = decryptSecret(row.accessToken, settings.encryptionKey);
    } catch {
      throw new GithubError('GITHUB_CREDENTIALS_UNAVAILABLE');
    }
    if (!row.expiresAt || row.expiresAt.getTime() >= Date.now() + 60000)
      return { connection: row, token };
    const runner = this.db.createQueryRunner();
    await runner.connect();
    let locked = false;
    const key = `github-refresh:${ownerId}`;
    try {
      const [lock]: { locked: boolean }[] = await runner.query(
        'SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked',
        [key],
      );
      locked = !!lock?.locked;
      if (!locked) throw new GithubError('GITHUB_REFRESH_PENDING', true);
      row = await this.secretRow(runner.manager, ownerId);
      if (!row?.connected || !row.accessToken) throw new GithubError('GITHUB_AUTH_REVOKED');
      if (!row.expiresAt || row.expiresAt.getTime() >= Date.now() + 60000)
        return { connection: row, token: decryptSecret(row.accessToken, settings.encryptionKey) };
      if (
        !row.refreshToken ||
        (row.refreshExpiresAt && row.refreshExpiresAt.getTime() <= Date.now())
      )
        throw new GithubError('GITHUB_AUTH_REVOKED');
      const updated = await this.github.refresh(
        decryptSecret(row.refreshToken, settings.encryptionKey),
      );
      const values = this.encryptedTokens(updated, settings.encryptionKey);
      if (!updated.refresh_token) {
        values.refreshToken = row.refreshToken;
        values.refreshExpiresAt = row.refreshExpiresAt;
      }
      const saved = await runner.manager.update(
        GithubConnection,
        { ownerId, version: row.version, connected: true },
        values,
      );
      if (saved.affected !== 1) {
        await this.github.revoke(updated.access_token).catch(() => undefined);
        throw new GithubError('GITHUB_CONNECTION_CHANGED', true);
      }
      Object.assign(row, values);
      return { connection: row, token: updated.access_token };
    } finally {
      if (locked)
        await runner
          .query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [key])
          .catch(() => undefined);
      await runner.release();
    }
  }
  async deactivate(ownerId: number, expectedVersion?: number) {
    await this.db.transaction(async (manager) => {
      const updated = await manager.update(
        GithubConnection,
        { ownerId, ...(expectedVersion === undefined ? {} : { version: expectedVersion }) },
        {
          version: () => 'version+1',
          connected: false,
          accessToken: null,
          refreshToken: null,
          stateHash: null,
          stateExpiresAt: null,
          stateSessionId: null,
        },
      );
      if (updated.affected) {
        await manager.update(BackupTarget, { ownerId }, { enabled: false });
        await manager.query(
          "UPDATE backup_runs SET status='cancelled',error_code='BACKUP_DISABLED',finished_at=now() WHERE status='queued' AND project_id IN (SELECT project_id FROM backup_targets WHERE owner_id=$1)",
          [ownerId],
        );
      }
    });
  }
  async webhook(bytes: Buffer, signature: string | undefined, event: string | undefined) {
    const settings = this.github.settings();
    const expected = createHmac('sha256', settings.webhookSecret).update(bytes).digest();
    if (
      !signature ||
      !/^sha256=[a-f0-9]{64}$/.test(signature) ||
      !timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))
    )
      throw new BadRequestException({
        code: 'GITHUB_SIGNATURE_INVALID',
        message: 'Invalid webhook signature',
      });
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new BadRequestException('Invalid webhook JSON');
    }
    if (!data || typeof data !== 'object' || Array.isArray(data))
      throw new BadRequestException('Invalid webhook payload');
    const installation = data.installation as { id?: number } | undefined;
    if (
      event === 'installation' &&
      ['deleted', 'suspend', 'suspended'].includes(String(data.action)) &&
      installation?.id
    ) {
      const owners = await this.db.manager.findBy(GithubConnection, {
        installationId: githubId(installation.id),
      });
      for (const row of owners) await this.deactivate(row.ownerId);
    }
    if (event === 'github_app_authorization' && data.action === 'revoked') {
      const sender = data.sender as { id?: number } | undefined;
      if (sender?.id) {
        const owners = await this.db.manager.findBy(GithubConnection, {
          githubUserId: githubId(sender.id),
        });
        for (const row of owners) await this.deactivate(row.ownerId);
      }
    }
    if (
      event === 'installation_repositories' &&
      data.action === 'removed' &&
      installation?.id &&
      Array.isArray(data.repositories_removed)
    ) {
      const ids = data.repositories_removed.map((repo: { id: number }) => githubId(repo.id));
      if (ids.length)
        await this.db.manager.update(
          BackupTarget,
          { installationId: githubId(installation.id), repositoryId: In(ids) },
          { enabled: false },
        );
    }
  }
  httpError(error: unknown) {
    if (error instanceof ServiceUnavailableException || error instanceof BadRequestException)
      return error;
    return new ServiceUnavailableException({
      code: error instanceof GithubError ? error.code : 'GITHUB_UNAVAILABLE',
      message: 'GitHub authorization or repository access could not be completed',
    });
  }
  private safeSettings() {
    try {
      return this.github.settings();
    } catch {
      return undefined;
    }
  }
  private secretRow(manager: EntityManager, ownerId: number, lock = false) {
    const query = manager
      .getRepository(GithubConnection)
      .createQueryBuilder('connection')
      .addSelect(['connection.accessToken', 'connection.refreshToken'])
      .where('connection.ownerId=:ownerId', { ownerId });
    if (lock) query.setLock('pessimistic_write');
    return query.getOne();
  }
  private encryptedTokens(tokens: GithubTokens, key: string) {
    return {
      accessToken: encryptSecret(tokens.access_token, key),
      refreshToken: tokens.refresh_token ? encryptSecret(tokens.refresh_token, key) : null,
      expiresAt: tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000) : null,
      refreshExpiresAt: tokens.refresh_token_expires_in
        ? new Date(Date.now() + tokens.refresh_token_expires_in * 1000)
        : null,
    };
  }
  private audit(manager: EntityManager, actor: UserActor, action: string, requestId: string) {
    return manager.insert(AuditEvent, {
      projectId: null,
      actorId: actor.userId,
      credentialId: actor.credentialId,
      channel: actor.channel,
      action,
      requestId,
    });
  }
}
