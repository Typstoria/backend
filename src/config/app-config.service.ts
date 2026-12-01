import type { Environment, WorkerEnvironment } from './environment';

export class AppConfigService {
  constructor(readonly environment: Environment | WorkerEnvironment) {}
  private get api(): Environment {
    if (!('MAIL_FROM' in this.environment))
      throw new Error('HTTP configuration is unavailable in a worker');
    return this.environment;
  }
  get production(): boolean {
    return this.environment.NODE_ENV === 'production';
  }
  get gitStoragePath(): string {
    return this.environment.GIT_STORAGE_PATH;
  }
  get gitBinaryPath(): string {
    return this.environment.GIT_BINARY_PATH;
  }
  get typstBinaryPath(): string {
    return this.environment.TYPST_BINARY_PATH;
  }
  get typstCatalogPath(): string | undefined {
    return this.environment.TYPST_CATALOG_PATH
      ? String(this.environment.TYPST_CATALOG_PATH)
      : undefined;
  }
  get github() {
    const e = this.environment;
    if (
      !e.GITHUB_APP_ID ||
      !e.GITHUB_APP_SLUG ||
      !e.GITHUB_CLIENT_ID ||
      !e.GITHUB_CLIENT_SECRET ||
      !e.GITHUB_APP_PRIVATE_KEY_PATH ||
      !e.GITHUB_TOKEN_ENCRYPTION_KEY ||
      !e.GITHUB_WEBHOOK_SECRET
    )
      return undefined;
    return {
      appId: String(e.GITHUB_APP_ID),
      slug: String(e.GITHUB_APP_SLUG),
      clientId: String(e.GITHUB_CLIENT_ID),
      clientSecret: String(e.GITHUB_CLIENT_SECRET),
      privateKeyPath: String(e.GITHUB_APP_PRIVATE_KEY_PATH),
      encryptionKey: String(e.GITHUB_TOKEN_ENCRYPTION_KEY),
      webhookSecret: String(e.GITHUB_WEBHOOK_SECRET),
    };
  }
  get tinymistRunner() {
    return this.environment.TINYMIST_RUNNER;
  }
  get tinymistDockerImage() {
    return this.environment.TINYMIST_DOCKER_IMAGE;
  }
  get tinymistBinaryPath(): string {
    return this.environment.TINYMIST_BINARY_PATH;
  }
  get editorWorkPath(): string {
    return this.environment.EDITOR_WORK_PATH;
  }
  get typstRunner(): 'docker' | 'linux' {
    return this.environment.TYPST_RUNNER;
  }
  get typstDockerBinaryPath(): string {
    return this.environment.TYPST_DOCKER_BINARY_PATH;
  }
  get typstDockerImage(): string {
    return this.environment.TYPST_DOCKER_IMAGE;
  }
  get compileWorkPath(): string {
    return this.environment.COMPILE_WORK_PATH;
  }
  get blobStoragePath(): string {
    return this.environment.BLOB_STORAGE_PATH;
  }
  get host(): string {
    return this.api.HOST;
  }
  get trustProxy(): false | string {
    return this.api.TRUST_PROXY === 'false' ? false : this.api.TRUST_PROXY;
  }
  get port(): number {
    return this.api.PORT;
  }
  get corsOrigins(): string[] {
    return this.api.CORS_ORIGINS;
  }
  get swaggerEnabled(): boolean {
    return this.api.SWAGGER_ENABLED;
  }
  get mcpOrigin(): string | undefined {
    return (
      this.api.MCP_PUBLIC_ORIGIN ?? (this.production ? undefined : `http://127.0.0.1:${this.port}`)
    );
  }
  get mcpOAuthCookieKey(): string | undefined {
    return this.api.MCP_OAUTH_COOKIE_KEY;
  }
  get accessTokenTtlSeconds(): number {
    return this.api.AUTH_ACCESS_TOKEN_TTL_SECONDS;
  }
  get verifyTtlSeconds(): number {
    return this.api.AUTH_VERIFY_TTL_SECONDS;
  }
  get resetTtlSeconds(): number {
    return this.api.AUTH_RESET_TTL_SECONDS;
  }
  get publicWebUrl(): string {
    return this.api.PUBLIC_WEB_URL;
  }
  get googleClientId(): string | undefined {
    return this.api.GOOGLE_CLIENT_ID;
  }
  get mailFrom(): string {
    return this.api.MAIL_FROM;
  }
  get mailjetApiKey(): string {
    return this.api.MAILJET_API_KEY;
  }
  get mailjetSecretKey(): string {
    return this.api.MAILJET_SECRET_KEY;
  }
}
