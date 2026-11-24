import type { Readable } from 'node:stream';
import { Worker } from 'node:worker_threads';
import { BadRequestException, HttpException, PayloadTooLargeException } from '@nestjs/common';

export const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
export const MAX_EXPANDED_BYTES = 64 * 1024 * 1024;
let activeParsers = 0;
export interface ArchiveEntry {
  path: string;
  bytes: Buffer;
}

/** Bounded in-memory staging. The parser never writes uploaded paths to the host filesystem. */
export async function readZip(bytes: Buffer): Promise<ArchiveEntry[]> {
  if (bytes.length > MAX_ARCHIVE_BYTES)
    throw new PayloadTooLargeException('ZIP upload is limited to 32 MiB');
  if (activeParsers >= 2)
    throw new HttpException(
      { code: 'ARCHIVE_BUSY', message: 'ZIP parser is busy; retry with the same idempotency key' },
      429,
    );
  activeParsers++;
  try {
    const worker = new Worker(`(${parseZip.toString()})()`, {
      eval: true,
      workerData: { bytes, library: require.resolve('yauzl') },
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: 128, stackSizeMb: 4 },
    });
    return await new Promise((resolve, reject) => {
      const fail = (code: string) =>
        reject(
          code === 'ARCHIVE_LIMIT'
            ? new PayloadTooLargeException({
                code,
                message: 'Archive exceeds entry, size or expansion limits',
              })
            : new BadRequestException({
                code,
                message:
                  'ZIP is invalid, encrypted, contains special files, conflicting paths or unsupported compression',
              }),
        );
      const timer = setTimeout(() => {
        void worker.terminate();
        fail('ARCHIVE_TIMEOUT');
      }, 20000);
      worker.once(
        'message',
        (result: { entries?: { path: string; bytes: Uint8Array }[]; error?: string }) => {
          clearTimeout(timer);
          void worker.terminate();
          if (result.error) fail(result.error);
          else resolve(result.entries!.map((e) => ({ path: e.path, bytes: Buffer.from(e.bytes) })));
        },
      );
      worker.once('error', () => {
        clearTimeout(timer);
        fail('INVALID_ARCHIVE');
      });
      worker.once('exit', (code) => {
        clearTimeout(timer);
        if (code !== 0) fail('INVALID_ARCHIVE');
      });
    });
  } finally {
    activeParsers--;
  }
}

export async function writeZip(entries: readonly ArchiveEntry[]): Promise<Buffer> {
  if (entries.reduce((sum, entry) => sum + entry.bytes.length, 0) > MAX_ARCHIVE_BYTES)
    throw new PayloadTooLargeException({
      code: 'ARCHIVE_LIMIT',
      message: 'Export must fit the 32 MiB ZIP transfer limit',
    });
  const { ZipFile } = await import('yazl');
  const zip = new ZipFile();
  const outputStream = zip.outputStream as Readable;
  return new Promise((resolve, reject) => {
    const output: Buffer[] = [];
    let size = 0;
    zip.on('error', reject);
    outputStream.on('error', reject);
    outputStream.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_ARCHIVE_BYTES) {
        outputStream.destroy();
        reject(
          new PayloadTooLargeException({
            code: 'ARCHIVE_LIMIT',
            message: 'Export must fit the 32 MiB ZIP transfer limit',
          }),
        );
      } else output.push(chunk);
    });
    outputStream.on('end', () => resolve(Buffer.concat(output)));
    for (const entry of [...entries].sort((a, b) => a.path.localeCompare(b.path)))
      zip.addBuffer(entry.bytes, entry.path, {
        compress: false,
        mtime: new Date('2000-01-01T00:00:00Z'),
        mode: 0o100600,
      });
    zip.end();
  });
}

function parseZip() {
  /* eslint-disable @typescript-eslint/no-require-imports -- fixed trusted worker bootstrap */
  const { workerData, parentPort } =
    require('node:worker_threads') as typeof import('node:worker_threads');
  const { crc32 } = require('node:zlib') as typeof import('node:zlib');
  const data = workerData as { bytes: Uint8Array; library: string };
  const zip = require(data.library) as typeof import('yauzl');
  const entries: { path: string; bytes: Buffer }[] = [];
  const paths = new Map<string, boolean>();
  let expanded = 0,
    actual = 0,
    count = 0,
    done = false;
  zip.fromBuffer(
    Buffer.from(data.bytes),
    { lazyEntries: true, validateEntrySizes: true, strictFileNames: true },
    (error, archive) => {
      const fail = (code = 'INVALID_ARCHIVE') => {
        if (done) return;
        done = true;
        archive?.close();
        parentPort!.postMessage({ error: code });
      };
      if (error || !archive) {
        fail();
        return;
      }
      archive.on('error', () => fail());
      archive.on('end', () => {
        if (!done) {
          for (const path of paths.keys()) {
            const segments = path.split('/');
            for (let i = 1; i < segments.length; i++)
              if (paths.get(segments.slice(0, i).join('/')) === false) {
                fail();
                return;
              }
          }
          done = true;
          parentPort!.postMessage({ entries });
        }
      });
      archive.on('entry', (entry: import('yauzl').Entry) => {
        if (done) return;
        const mode = (entry.externalFileAttributes >>> 16) & 0xf000;
        const directory = entry.fileName.endsWith('/');
        const path = (directory ? entry.fileName.slice(0, -1) : entry.fileName).normalize('NFC');
        const segments = path.split('/');
        // Git hosting ZIPs can put the entire project under one wrapper directory.
        const transferPath = segments[1] === '.typstoria' ? segments.slice(1).join('/') : path;
        expanded += entry.uncompressedSize;
        if (
          ++count > 1100 ||
          expanded > 64 * 1024 * 1024 ||
          // A single portable annotation list can exceed the usual per-file limit.
          entry.uncompressedSize >
            (transferPath === '.typstoria/annotations.json' ? 32 : 10) * 1024 * 1024 ||
          entry.uncompressedSize > 100 * Math.max(1, entry.compressedSize)
        ) {
          fail('ARCHIVE_LIMIT');
          return;
        }
        if (
          !path ||
          Buffer.byteLength(path) > 1024 ||
          /[\\:\p{Cc}]/u.test(path) ||
          segments.some(
            (s) =>
              !s ||
              s === '.' ||
              s === '..' ||
              s.toLowerCase() === '.git' ||
              Buffer.byteLength(s) > 255,
          ) ||
          (segments.some((s) => s.toLowerCase() === '.typstoria') &&
            ![
              '.typstoria',
              '.typstoria/materials',
              '.typstoria/transfer.json',
              '.typstoria/context.txt',
              '.typstoria/annotations.json',
            ].includes(transferPath) &&
            !/^\.typstoria\/materials\/\d{1,3}$/.test(transferPath)) ||
          paths.has(path) ||
          paths.size >= 1100 ||
          entry.generalPurposeBitFlag & 65 ||
          ![0, 8].includes(entry.compressionMethod) ||
          ![0, 0x8000, 0x4000].includes(mode) ||
          (mode === 0x4000 && !directory) ||
          (directory && entry.uncompressedSize !== 0) ||
          entry.extraFields.some((e) => [0x000d, 0x756e].includes(e.id))
        ) {
          fail();
          return;
        }
        paths.set(path, directory);
        if (directory) {
          archive.readEntry();
          return;
        }
        archive.openReadStream(entry, (err, stream) => {
          if (err || !stream) {
            fail();
            return;
          }
          const chunks: Buffer[] = [];
          let entrySize = 0;
          stream.on('error', () => fail());
          stream.on('data', (chunk: Buffer) => {
            actual += chunk.length;
            entrySize += chunk.length;
            if (actual > 64 * 1024 * 1024 || entrySize > entry.uncompressedSize) {
              stream.destroy();
              fail('ARCHIVE_LIMIT');
              return;
            }
            chunks.push(chunk);
          });
          stream.on('end', () => {
            if (done) return;
            const bytes = Buffer.concat(chunks);
            if (bytes.length !== entry.uncompressedSize || crc32(bytes) !== entry.crc32) {
              fail();
              return;
            }
            entries.push({ path, bytes });
            archive.readEntry();
          });
        });
      });
      archive.readEntry();
    },
  );
  /* eslint-enable @typescript-eslint/no-require-imports */
}
