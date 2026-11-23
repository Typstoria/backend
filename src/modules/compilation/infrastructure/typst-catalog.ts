import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { normalizedProjectPath } from '../../projects/domain/text-changes';

const MAX_BYTES = 128 * 1024 * 1024,
  MAX_FILES = 5000;
const schema = z.strictObject({
  version: z.literal(1),
  files: z
    .array(
      z.strictObject({
        path: z.string(),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        sizeBytes: z
          .number()
          .int()
          .min(0)
          .max(16 * 1024 * 1024),
      }),
    )
    .max(MAX_FILES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
type Catalog = z.infer<typeof schema>;
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const catalogHash = (files: Catalog['files']) => hash(JSON.stringify(files));
function assetPath(path: string) {
  normalizedProjectPath(path);
  if (
    !/^packages\/[a-z0-9-]+\/[a-z0-9-]+\/\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?\/.+/.test(path) &&
    !(path.startsWith('fonts/') && /\.(?:ttf|otf|woff2?)$/i.test(path))
  )
    throw new Error('Invalid catalog asset path');
  return path;
}
async function regularFile(root: string, path: string) {
  let cursor = root;
  for (const part of path.split('/')) {
    cursor = join(cursor, part);
    const stat = await lstat(cursor);
    if (stat.isSymbolicLink()) throw new Error('Catalog symlinks are forbidden');
  }
  const stat = await lstat(cursor);
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error('Invalid catalog file');
  return cursor;
}

/** Operator-only seal: no downloads, no overwrite, no hooks; publish a new directory for each release. */
export async function sealCatalog(directory: string): Promise<Catalog> {
  const root = resolve(directory),
    files: Catalog['files'] = [];
  let bytes = 0;
  const walk = async (relative: string) => {
    const path = join(root, relative),
      stat = await lstat(path);
    if (stat.isSymbolicLink()) throw new Error('Catalog symlinks are forbidden');
    if (stat.isDirectory()) {
      for (const name of (await readdir(path)).sort())
        await walk(relative ? relative + '/' + name : name);
    } else {
      assetPath(relative);
      const content = await readFile(await regularFile(root, relative));
      bytes += content.length;
      if (bytes > MAX_BYTES || files.length >= MAX_FILES) throw new Error('Catalog limit exceeded');
      files.push({ path: relative, sha256: hash(content), sizeBytes: content.length });
    }
  };
  await walk('');
  files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  const manifest: Catalog = { version: 1, files, sha256: catalogHash(files) };
  const serialized = JSON.stringify(manifest, null, 2) + '\n';
  if (Buffer.byteLength(serialized) > 2 * 1024 * 1024)
    throw new Error('Catalog manifest too large');
  await writeFile(join(root, 'manifest.json'), serialized, {
    flag: 'wx',
    mode: 0o600,
  });
  return manifest;
}

/** Copy and verify a bounded immutable catalog before native execution; only declared files enter the sandbox. */
export async function materializeCatalog(
  directory: string | undefined,
  destination: string,
): Promise<string> {
  // The attempt parent remains private; sandbox UIDs can read the readonly bind mounts.
  await mkdir(join(destination, 'packages'), { recursive: true, mode: 0o755 });
  await mkdir(join(destination, 'fonts'), { recursive: true, mode: 0o755 });
  if (!directory) return catalogHash([]);
  const root = resolve(directory);
  const manifest = await readCatalog(directory);
  for (const file of manifest.files) {
    assetPath(file.path);
    const path = await regularFile(root, file.path),
      content = await readFile(path);
    if (content.length !== file.sizeBytes || hash(content) !== file.sha256)
      throw new Error('Catalog integrity failure');
    const target = join(destination, file.path);
    await mkdir(dirname(target), { recursive: true, mode: 0o755 });
    await writeFile(target, content, { mode: 0o444, flag: 'wx' });
  }
  return manifest.sha256;
}

async function readCatalog(directory: string): Promise<Catalog> {
  const root = resolve(directory);
  if ((await lstat(root)).isSymbolicLink()) throw new Error('Catalog root cannot be a symlink');
  const manifestPath = await regularFile(root, 'manifest.json');
  if ((await lstat(manifestPath)).size > 2 * 1024 * 1024)
    throw new Error('Catalog manifest too large');
  const manifest = schema.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
  if (
    manifest.sha256 !== catalogHash(manifest.files) ||
    new Set(manifest.files.map((f) => f.path)).size !== manifest.files.length ||
    manifest.files.reduce((n, f) => n + f.sizeBytes, 0) > MAX_BYTES
  )
    throw new Error('Catalog integrity failure');
  for (const file of manifest.files) assetPath(file.path);
  return manifest;
}
export async function catalogMetadata(directory: string | undefined) {
  const manifest = directory
    ? await readCatalog(directory)
    : { version: 1, files: [], sha256: catalogHash([]) };
  const packages = new Map<
    string,
    { namespace: string; name: string; version: string; import: string }
  >();
  const fonts: { name: string; sha256: string; sizeBytes: number }[] = [];
  for (const file of manifest.files) {
    if (file.path.startsWith('fonts/'))
      fonts.push({ name: file.path.slice(6), sha256: file.sha256, sizeBytes: file.sizeBytes });
    else {
      const [, namespace, name, version] = file.path.split('/') as [string, string, string, string];
      const key = `@${namespace}/${name}:${version}`;
      packages.set(key, { namespace, name, version, import: key });
    }
  }
  return {
    configured: !!directory,
    sha256: manifest.sha256,
    packages: [...packages.values()],
    fonts,
  };
}
