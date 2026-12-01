import { z } from 'zod';

const originSchema = z.url().refine((value) => {
  const url = URL.parse(value);
  if (!url) return false;
  return (
    ['http:', 'https:'].includes(url.protocol) &&
    url.origin === value &&
    !url.username &&
    !url.password
  );
}, 'Use an HTTP(S) origin without a path, credentials or trailing slash');

export const databaseEnvironmentSchema = z.object({
  DATABASE_URL: z
    .url()
    .refine((value) => ['postgres:', 'postgresql:'].includes(URL.parse(value)?.protocol ?? '')),
  DATABASE_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60000).default(5000),
  DATABASE_QUERY_TIMEOUT_MS: z.coerce.number().int().min(100).max(60000).default(5000),
  DATABASE_POOL_SIZE: z.coerce.number().int().min(1).max(100).default(10),
});

const optionalSetting = (schema: z.ZodType) =>
  z.preprocess((value) => (value === '' ? undefined : value), schema.optional());
const workerEnvironmentSchema = databaseEnvironmentSchema.extend({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  GIT_STORAGE_PATH: z.string().trim().min(1).default('.local/history'),
  GIT_BINARY_PATH: z.string().trim().min(1).default('/usr/bin/git'),
  TYPST_BINARY_PATH: z.string().trim().min(1).default('/usr/local/bin/typst'),
  TYPST_CATALOG_PATH: optionalSetting(z.string().trim().min(1)),
  GITHUB_APP_ID: optionalSetting(z.string().regex(/^[1-9]\d{0,18}$/)),
  GITHUB_APP_SLUG: optionalSetting(z.string().regex(/^[a-z0-9-]{1,100}$/)),
  GITHUB_CLIENT_ID: optionalSetting(z.string().min(1).max(200)),
  GITHUB_CLIENT_SECRET: optionalSetting(z.string().min(1)),
  GITHUB_APP_PRIVATE_KEY_PATH: optionalSetting(z.string().trim().min(1)),
  GITHUB_TOKEN_ENCRYPTION_KEY: optionalSetting(z.string().regex(/^[A-Za-z0-9_-]{43}$/)),
  GITHUB_WEBHOOK_SECRET: optionalSetting(z.string().min(32)),
  TINYMIST_RUNNER: z
    .enum(['docker', 'linux'])
    .default(process.platform === 'linux' ? 'linux' : 'docker'),
  TINYMIST_DOCKER_IMAGE: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9./:_-]*(?:@sha256:[a-f0-9]{64})?$/)
    .default('typstoria-tinymist:0.14.6'),
  TINYMIST_BINARY_PATH: z.string().trim().min(1).default('/usr/local/bin/tinymist'),
  EDITOR_WORK_PATH: z.string().trim().min(1).default('.local/editor'),
  MATERIAL_PDF_RUNNER: z.enum(['docker', 'linux']).default('docker'),
  TYPST_RUNNER: z.enum(['docker', 'linux']).default('docker'),
  TYPST_DOCKER_BINARY_PATH: z.string().trim().min(1).default('docker'),
  TYPST_DOCKER_IMAGE: z
    .string()
    .trim()
    .regex(
      /^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/,
      'Use a digest-pinned Docker image reference',
    )
    .default(
      'ghcr.io/typst/typst:0.14.2@sha256:b756590c0713ca5707654f3035e345c1d25dece2051817c11cc5591ae89992d4',
    ),
  COMPILE_WORK_PATH: z.string().trim().min(1).default('.local/compile'),
  RETENTION_DELETED_PROJECT_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  RETENTION_PROPOSAL_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  RETENTION_AUDIT_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  BLOB_STORAGE_PATH: z.string().trim().min(1).default('.local/blobs'),
});

const environmentSchema = workerEnvironmentSchema
  .extend({
    HOST: z.string().min(1).default('127.0.0.1'),
    TRUST_PROXY: z.union([z.enum(['false', 'loopback']), z.ipv4()]).default('false'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    CORS_ORIGINS: z
      .string()
      .default('http://localhost:5173')
      .transform((value) => value.split(',').map((origin) => origin.trim()))
      .pipe(z.array(originSchema).min(1)),
    SWAGGER_ENABLED: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    PUBLIC_WEB_URL: originSchema.default('http://localhost:5173'),
    MCP_PUBLIC_ORIGIN: z.preprocess(
      (value) => (value === '' ? undefined : value),
      originSchema.optional(),
    ),
    MCP_OAUTH_COOKIE_KEY: z.preprocess(
      (value) => (value === '' ? undefined : value),
      z
        .string()
        .regex(/^[A-Za-z0-9_-]{43}$/)
        .optional(),
    ),
    AUTH_ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(2592000).default(604800),
    AUTH_VERIFY_TTL_SECONDS: z.coerce.number().int().min(60).max(604800).default(86400),
    AUTH_RESET_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
    GOOGLE_CLIENT_ID: z.preprocess(
      (value) => (typeof value === 'string' && !value.trim() ? undefined : value),
      z
        .string()
        .trim()
        .max(255)
        .regex(/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/)
        .optional(),
    ),
    MAIL_FROM: z.email(),
    MAILJET_API_KEY: z.string().trim().min(1),
    MAILJET_SECRET_KEY: z.string().trim().min(1),
  })
  .superRefine((config, context) => {
    if (
      config.MCP_PUBLIC_ORIGIN &&
      !config.MCP_PUBLIC_ORIGIN.startsWith('https://') &&
      (config.NODE_ENV === 'production' ||
        !['localhost', '127.0.0.1', '[::1]'].includes(
          URL.parse(config.MCP_PUBLIC_ORIGIN)?.hostname ?? '',
        ))
    )
      context.addIssue({
        code: 'custom',
        path: ['MCP_PUBLIC_ORIGIN'],
        message: 'HTTPS required outside local development',
      });
    if (
      config.MCP_OAUTH_COOKIE_KEY &&
      config.NODE_ENV === 'production' &&
      !config.MCP_PUBLIC_ORIGIN
    )
      context.addIssue({
        code: 'custom',
        path: ['MCP_PUBLIC_ORIGIN'],
        message: 'Public HTTPS origin required for OAuth',
      });
    if (config.NODE_ENV === 'production' && !config.PUBLIC_WEB_URL.startsWith('https://'))
      context.addIssue({
        code: 'custom',
        path: ['PUBLIC_WEB_URL'],
        message: 'HTTPS required in production',
      });
  });

export type DatabaseEnvironment = z.infer<typeof databaseEnvironmentSchema>;
export type WorkerEnvironment = z.infer<typeof workerEnvironmentSchema>;
export type Environment = Omit<z.infer<typeof environmentSchema>, 'SWAGGER_ENABLED'> & {
  SWAGGER_ENABLED: boolean;
};

function parse<S extends z.ZodType>(schema: S, input: Record<string, unknown>): z.infer<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map((issue) => issue.path.join('.')))];
    throw new Error(`Invalid environment variables: ${fields.join(', ')}`);
  }
  return result.data;
}

export function validateDatabaseEnvironment(input: Record<string, unknown>): DatabaseEnvironment {
  return parse(databaseEnvironmentSchema, input);
}
export function validateWorkerEnvironment(input: Record<string, unknown>): WorkerEnvironment {
  return parse(workerEnvironmentSchema, input);
}
export function validateEnvironment(input: Record<string, unknown>): Environment {
  const config = parse(environmentSchema, input);
  return { ...config, SWAGGER_ENABLED: config.SWAGGER_ENABLED ?? config.NODE_ENV !== 'production' };
}
