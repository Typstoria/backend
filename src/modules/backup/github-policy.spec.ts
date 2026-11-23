import { backupBranch, encryptSecret, decryptSecret, githubId } from './github-policy';
import { gitBlobSha } from './github-api';
it('encrypts independent tokens with authenticated nonces and rejects tampering or a wrong key', () => {
  const key = Buffer.alloc(32, 1).toString('base64url'),
    token = 'private-user-token',
    first = encryptSecret(token, key),
    second = encryptSecret(token, key);
  expect(first).not.toContain(token);
  expect(first).not.toBe(second);
  expect(decryptSecret(first, key)).toBe(token);
  expect(() => decryptSecret(first, Buffer.alloc(32, 2).toString('base64url'))).toThrow();
  const parts = first.split('.');
  parts[3] = Buffer.from('tampered').toString('base64url');
  expect(() => decryptSecret(parts.join('.'), key)).toThrow();
});
it('limits backup refs and preserves GitHub IDs beyond PostgreSQL int32 safely', () => {
  expect(backupBranch('typstoria/project-15')).toBe('typstoria/project-15');
  for (const branch of [
    'main',
    'typstoria/../main',
    'typstoria/a.lock',
    'typstoria//a',
    'typstoria/.hidden',
    'typstoria/a..b',
  ])
    expect(() => backupBranch(branch)).toThrow();
  expect(githubId('5000000000')).toBe('5000000000');
  expect(() => githubId('9999999999999999999')).toThrow();
});
it('uses actual Git blob object IDs for unchanged resource reuse', () => {
  expect(gitBlobSha(Buffer.from('hello\n'))).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
});
