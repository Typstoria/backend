import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { materializeCatalog, sealCatalog } from './typst-catalog';
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'typstoria-catalog-'));
});
afterEach(async () => rm(root, { recursive: true, force: true }));
it('seals a deterministic manifest and copies exactly verified package/font bytes', async () => {
  const source = join(root, 'source');
  await mkdir(join(source, 'packages', 'preview', 'example', '0.1.0'), { recursive: true });
  await mkdir(join(source, 'fonts'));
  await writeFile(join(source, 'fonts', 'example.ttf'), 'font fixture');
  await writeFile(
    join(source, 'packages', 'preview', 'example', '0.1.0', 'lib.typ'),
    '#let value = 42',
  );
  const manifest = await sealCatalog(source);
  expect(manifest.files).toHaveLength(2);
  expect(await materializeCatalog(source, join(root, 'target'))).toBe(manifest.sha256);
  expect(await readFile(join(root, 'target', 'fonts', 'example.ttf'), 'utf8')).toBe('font fixture');
  await expect(sealCatalog(source)).rejects.toThrow();
  await writeFile(join(source, 'fonts', 'example.ttf'), 'tampered');
  await expect(materializeCatalog(source, join(root, 'bad'))).rejects.toThrow('integrity');
});
it('rejects symlinks and unsafe manifests instead of exposing host files', async () => {
  const source = join(root, 'source');
  await mkdir(join(source, 'fonts'), { recursive: true });
  await writeFile(join(root, 'secret'), 'private');
  await symlink(join(root, 'secret'), join(source, 'fonts', 'secret.ttf'));
  await expect(sealCatalog(source)).rejects.toThrow('symlink');
  await rm(join(source, 'fonts', 'secret.ttf'));
  await writeFile(
    join(source, 'manifest.json'),
    JSON.stringify({
      version: 1,
      files: [{ path: '../secret', sizeBytes: 7, sha256: 'a'.repeat(64) }],
      sha256: 'a'.repeat(64),
    }),
  );
  await expect(materializeCatalog(source, join(root, 'target'))).rejects.toThrow();
});
