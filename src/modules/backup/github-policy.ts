import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
export const githubId = (value: number | string): string => {
  const id = String(value);
  if (!/^[1-9]\d{0,18}$/.test(id) || !Number.isSafeInteger(Number(value)))
    throw new Error('Invalid GitHub ID');
  return id;
};
export function backupBranch(value: string, existing = false): string {
  if (
    value.length > 200 ||
    !value ||
    value === '@' ||
    value.startsWith('-') ||
    // eslint-disable-next-line no-control-regex -- Git ref names reject ASCII control characters.
    /[\x00-\x20\x7f~^:?*[\\]/.test(value) ||
    value.includes('@{') ||
    (!existing && !/^typstoria\/[A-Za-z0-9._/-]+$/.test(value)) ||
    value.includes('..') ||
    value.endsWith('.') ||
    value.split('/').some((s) => !s || s.startsWith('.') || s.endsWith('.lock'))
  )
    throw new BadRequestException({
      code: 'INVALID_BACKUP_BRANCH',
      message: 'Use a valid existing branch or a dedicated typstoria/<name> branch',
    });
  return value;
}
export function encryptSecret(secret: string, key: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64url'), iv);
  const bytes = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return [
    'v1',
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    bytes.toString('base64url'),
  ].join('.');
}
export function decryptSecret(secret: string, key: string): string {
  const [version, iv, tag, body] = secret.split('.');
  if (version !== 'v1' || !iv || !tag || !body) throw new Error('Invalid encrypted credential');
  const cipher = createDecipheriv(
    'aes-256-gcm',
    Buffer.from(key, 'base64url'),
    Buffer.from(iv, 'base64url'),
  );
  cipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([cipher.update(Buffer.from(body, 'base64url')), cipher.final()]).toString(
    'utf8',
  );
}
export class GithubError extends Error {
  constructor(
    readonly code: string,
    readonly retryable = false,
  ) {
    super(code);
  }
}
