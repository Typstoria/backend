import { deflateRawSync } from 'node:zlib';
import { zipFixture } from '../../../test/fixtures/materials';
import { pngResource } from '../../../test/fixtures/resources';
import {
  ANNOTATIONS_PATH,
  contentHash,
  exportBundle,
  importBundle,
  MANIFEST_PATH,
  type TransferBundle,
} from './bundle';
import { readZip, writeZip } from './zip';

const source = (): TransferBundle => ({
  directories: ['empty/nested'],
  entrypoint: 'main.typ',
  contextText: 'private notes',
  files: [
    {
      path: 'main.typ',
      contentKind: 'text',
      mediaType: 'text/plain; charset=utf-8',
      bytes: Buffer.from('= Заголовок\n#image("assets/photo.png")'),
    },
    { path: 'assets/photo.png', contentKind: 'binary', mediaType: 'image/png', bytes: pngResource },
  ],
  materials: [
    {
      name: 'Research',
      filename: 'notes.txt',
      mediaType: 'text/plain',
      bytes: Buffer.from('facts'),
    },
  ],
});
const central = (zip: Buffer) => zip.indexOf(Buffer.from([80, 75, 1, 2]));

describe('portable transfer archives', () => {
  it('round-trips document/project profiles, original resource bytes and context materials', async () => {
    const original = source();
    const project = await importBundle(await exportBundle(original, 'project'));
    expect(project).toEqual(original);
    const document = await importBundle(await exportBundle(original, 'document'));
    expect(document).toEqual({ ...original, contextText: '', materials: [] });
    const paths = (await readZip(await exportBundle(original, 'document'))).map((e) => e.path);
    expect(paths).toContain(MANIFEST_PATH);
    expect(paths.some((p) => p.includes('materials/'))).toBe(false);
  });
  it('refuses missing, changed or undeclared annotation sidecars', async () => {
    const original = { ...source(), annotations: [] };
    const entries = await readZip(await exportBundle(original, 'project'));
    expect((await importBundle(await writeZip(entries))).annotations).toEqual([]);
    const withoutNotes = entries.filter((entry) => entry.path !== ANNOTATIONS_PATH);
    await expect(importBundle(await writeZip(withoutNotes))).rejects.toMatchObject({
      response: { code: 'INVALID_TRANSFER_MANIFEST' },
    });
    const changed = entries.map((entry) =>
      entry.path === ANNOTATIONS_PATH ? { ...entry, bytes: Buffer.from('[{}]') } : entry,
    );
    await expect(importBundle(await writeZip(changed))).rejects.toMatchObject({
      response: { code: 'INVALID_TRANSFER_MANIFEST' },
    });
    const wrapped = entries.map((entry) => ({ ...entry, path: `repo-commit/${entry.path}` }));
    await expect(
      importBundle(
        await writeZip([...wrapped, { path: 'outside.typ', bytes: Buffer.from('Hidden') }]),
      ),
    ).rejects.toThrow();
  });
  it('imports a plain ZIP, demands explicit entrypoint for ambiguity and preserves BOM bytes', async () => {
    const bytes = zipFixture({ 'main.typ': '= Document', 'chapter.typ': '== Chapter' });
    await expect(importBundle(bytes)).rejects.toMatchObject({
      response: { code: 'ENTRYPOINT_REQUIRED' },
    });
    expect((await importBundle(bytes, 'chapter.typ')).entrypoint).toBe('chapter.typ');
    const bom = zipFixture({ 'main.typ': '\uFEFF= Title' });
    expect((await importBundle(bom)).files[0]!.bytes).toEqual(Buffer.from('\uFEFF= Title'));
  });
  it('rejects traversal, absolute/Windows/reserved paths, special files, encryption and CRC damage', async () => {
    for (const path of [
      '../escape',
      '/absolute',
      'C:/windows',
      'a\\b',
      '.git/config',
      '.git/',
      '.typstoria/unknown',
    ])
      await expect(
        importBundle(
          zipFixture({ 'main.typ': '= Document', [path]: path.endsWith('/') ? '' : 'bad' }),
        ),
      ).rejects.toThrow();
    for (const mode of [0xa000, 0x6000, 0x1000]) {
      const archive = zipFixture({ 'main.typ': '= Good' });
      archive.writeUInt32LE((mode * 65536) >>> 0, central(archive) + 38);
      await expect(importBundle(archive)).rejects.toThrow();
    }
    const encrypted = zipFixture({ 'main.typ': '= Good' });
    encrypted.writeUInt16LE(1, central(encrypted) + 8);
    await expect(importBundle(encrypted)).rejects.toThrow();
    const corrupt = zipFixture({ 'main.typ': '= Good' });
    corrupt[38] = corrupt[38]! ^ 1;
    await expect(importBundle(corrupt)).rejects.toThrow();
  });
  it('rejects duplicate normalized paths, file/directory conflicts, expansion bombs and unsupported formats', async () => {
    await expect(
      importBundle(
        zipFixture({ 'main.typ': '= Document', 'é.typ': 'text', 'e\u0301.typ': 'text' }),
      ),
    ).rejects.toThrow();
    await expect(
      importBundle(zipFixture({ 'main.typ': '= Document', a: 'text', 'a/b/': '' })),
    ).rejects.toThrow();
    const bomb = zipFixture({ 'main.typ': 'text' });
    bomb.writeUInt32LE(64 * 1024 * 1024, central(bomb) + 24);
    await expect(importBundle(bomb)).rejects.toThrow();
    const method = zipFixture({ 'main.typ': 'text' });
    method.writeUInt16LE(12, central(method) + 10);
    await expect(importBundle(method)).rejects.toThrow();
    await expect(
      importBundle(zipFixture({ 'main.typ': '= Document', 'photo.png': 'not PNG' })),
    ).rejects.toThrow();
  });
  it('rejects forged manifest hashes, undeclared files and context hidden in a document profile', async () => {
    const entries = await readZip(await exportBundle(source(), 'project'));
    const values = Object.fromEntries(entries.map((e) => [e.path, e.bytes.toString('utf8')]));
    // Use a text-only bundle here: malformed JSON/hash tests must not depend on resource decoding.
    const manifest = {
      format: 'typstoria',
      version: 1,
      profile: 'document',
      entrypoint: 'main.typ',
      files: [
        {
          path: 'main.typ',
          contentKind: 'text',
          mediaType: 'text/plain; charset=utf-8',
          sha256: contentHash(Buffer.from('= Good')),
        },
      ],
    };
    await expect(
      importBundle(
        zipFixture({ 'main.typ': '= Tampered', [MANIFEST_PATH]: JSON.stringify(manifest) }),
      ),
    ).rejects.toThrow();
    await expect(
      importBundle(
        zipFixture({
          'main.typ': '= Good',
          'extra.txt': 'hidden',
          [MANIFEST_PATH]: JSON.stringify(manifest),
        }),
      ),
    ).rejects.toThrow();
    await expect(
      importBundle(
        zipFixture({
          'main.typ': '= Good',
          [MANIFEST_PATH]: JSON.stringify({ ...manifest, contextText: 'secret' }),
        }),
      ),
    ).rejects.toThrow();
    expect(values[MANIFEST_PATH]).not.toContain('projectId');
  });
  it('handles standard deflated ZIP input without extracting files onto disk', async () => {
    const original = Buffer.from('= A normal document with sufficiently varied text.');
    const compressed = deflateRawSync(original);
    const stored = zipFixture({ 'main.typ': original.toString() });
    const nameSize = Buffer.byteLength('main.typ');
    const oldCentral = central(stored);
    const archive = Buffer.concat([
      stored.subarray(0, 30 + nameSize),
      compressed,
      stored.subarray(oldCentral),
    ]);
    const c = central(archive);
    archive.writeUInt16LE(8, 8);
    archive.writeUInt32LE(compressed.length, 18);
    archive.writeUInt16LE(8, c + 10);
    archive.writeUInt32LE(compressed.length, c + 20);
    archive.writeUInt32LE(c, archive.length - 6);
    expect((await importBundle(archive)).files[0]!.bytes).toEqual(original);
  });
  it('bounds concurrent parser work and releases capacity after completion', async () => {
    const bytes = zipFixture({ 'main.typ': '= Safe' });
    const results = await Promise.allSettled([readZip(bytes), readZip(bytes), readZip(bytes)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    const failure = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(failure.reason).toMatchObject({ status: 429, response: { code: 'ARCHIVE_BUSY' } });
    await expect(readZip(bytes)).resolves.toHaveLength(1);
  });
});
