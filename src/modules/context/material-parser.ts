import { Worker } from 'node:worker_threads';
import { extractPdfInDocker } from './docker-pdf';
import type { MaterialChunk } from './material-version.entity';

export const PARSER_FINGERPRINT = 'context-v2:csv7-saxes6-yauzl3-poppler';

/** Only bytes cross the worker boundary. No uploaded code, formulas, URLs or XML entities execute. */
export async function extractMaterial(bytes: Buffer, filename: string): Promise<MaterialChunk[]> {
  const pdfText =
    filename.split('.').at(-1)?.toLowerCase() === 'pdf' &&
    process.env.MATERIAL_PDF_RUNNER !== 'linux'
      ? await extractPdfInDocker(bytes)
      : undefined;
  const worker = new Worker(`(${parseInside.toString()})()`, {
    eval: true,
    workerData: {
      bytes: pdfText === undefined ? bytes : new Uint8Array(),
      pdfText,
      filename,
      csv: require.resolve('csv-parse/sync'),
      zip: require.resolve('yauzl'),
      xml: require.resolve('saxes'),
    },
    resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    env: {},
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new Error('EXTRACTION_TIMEOUT'));
    }, 20_000);
    worker.once('message', (result: { chunks?: MaterialChunk[]; error?: string }) => {
      clearTimeout(timer);
      if (result.error) reject(new Error(result.error));
      else resolve(result.chunks!);
      void worker.terminate();
    });
    worker.once('error', () => {
      clearTimeout(timer);
      reject(new Error('EXTRACTION_FAILED'));
    });
    worker.once('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error('EXTRACTION_FAILED'));
    });
  });
}

// This self-contained function is serialized into a memory-limited worker, in source and built runs.
function parseInside() {
  /* eslint-disable @typescript-eslint/no-require-imports -- trusted worker bootstrap, never imported from upload paths */
  const { workerData, parentPort } =
    require('node:worker_threads') as typeof import('node:worker_threads');
  const data = workerData as {
    bytes: Uint8Array;
    pdfText?: string;
    filename: string;
    csv: string;
    zip: string;
    xml: string;
  };
  const bytes = Buffer.from(data.bytes);
  const chunks: MaterialChunk[] = [];
  let total = 0;
  const add = (text: string, provenance: Omit<MaterialChunk, 'index' | 'text'>) => {
    if (!text.trim()) return;
    total += Buffer.byteLength(text);
    if (total > 2 * 1024 * 1024 || chunks.length >= 2000) throw new Error('EXTRACTION_LIMIT');
    for (let offset = 0; offset < text.length; offset += 8000) {
      let end = Math.min(offset + 8000, text.length);
      if (end < text.length && (text.charCodeAt(end) & 0xfc00) === 0xdc00) end--;
      chunks.push({ index: chunks.length, text: text.slice(offset, end), ...provenance });
      if (end < offset + 8000) offset--;
      if (chunks.length > 2000) throw new Error('EXTRACTION_LIMIT');
    }
  };
  const utf8 = (content: Buffer) =>
    new TextDecoder('utf-8', { fatal: true }).decode(content).replace(/^\uFEFF/, '');
  const run = async () => {
    const extension = data.filename.split('.').at(-1)!.toLowerCase();
    if (extension === 'txt' || extension === 'md') {
      utf8(bytes)
        .split(/\r?\n/)
        .forEach((line, i) => add(line, { line: i + 1 }));
    } else if (extension === 'csv') {
      const { parse } = require(data.csv) as typeof import('csv-parse/sync');
      const rows = parse(utf8(bytes), {
        bom: true,
        relax_column_count: true,
        max_record_size: 65536,
      }) as string[][];
      if (rows.length > 20000) throw new Error('EXTRACTION_LIMIT');
      rows.forEach((cells, i) => add(cells.join(' | '), { row: i + 1 }));
    } else if (extension === 'pdf') {
      const { spawn } = require('node:child_process') as typeof import('node:child_process');
      const text =
        data.pdfText ??
        (await new Promise<string>((resolve, reject) => {
          const child = spawn(
            '/usr/bin/bwrap',
            [
              '--unshare-all',
              '--die-with-parent',
              '--new-session',
              '--ro-bind',
              '/usr',
              '/usr',
              '--ro-bind',
              '/lib',
              '/lib',
              '--ro-bind',
              '/lib64',
              '/lib64',
              '--proc',
              '/proc',
              '--dev',
              '/dev',
              '--tmpfs',
              '/tmp',
              '--',
              '/usr/bin/prlimit',
              '--as=268435456',
              '--cpu=10',
              '--nproc=32',
              '--',
              '/usr/bin/pdftotext',
              '-f',
              '1',
              '-l',
              '101',
              '-layout',
              '-',
              '-',
            ],
            {
              env: { PATH: '/usr/bin', LANG: 'C.UTF-8' },
              stdio: ['pipe', 'pipe', 'pipe'],
              timeout: 15000,
              killSignal: 'SIGKILL',
            },
          );
          const output: Buffer[] = [];
          let size = 0;
          let limited = false;
          child.stdout.on('data', (buffer: Buffer) => {
            size += buffer.length;
            if (size > 2 * 1024 * 1024) {
              limited = true;
              child.kill('SIGKILL');
            } else output.push(buffer);
          });
          child.stderr.resume();
          child.stdin.on('error', () => undefined);
          child.on('error', () => reject(new Error('PARSER_UNAVAILABLE')));
          child.on('close', (code) =>
            code === 0 && !limited
              ? resolve(Buffer.concat(output).toString('utf8'))
              : reject(new Error(limited ? 'EXTRACTION_LIMIT' : 'PDF_EXTRACTION_FAILED')),
          );
          child.stdin.end(bytes);
        }));
      const pages = text.split('\f');
      if (pages.at(-1) === '') pages.pop();
      if (pages.length > 100) throw new Error('EXTRACTION_LIMIT');
      pages.forEach((page, i) => add(page, { page: i + 1 }));
      if (!chunks.length) throw new Error('NO_TEXT_LAYER');
    } else if (extension === 'xlsx') {
      const zip = require(data.zip) as typeof import('yauzl');
      const { SaxesParser } = require(data.xml) as typeof import('saxes');
      const entries = new Map<string, Buffer>();
      await new Promise<void>((resolve, reject) => {
        zip.fromBuffer(
          bytes,
          { lazyEntries: true, validateEntrySizes: true, strictFileNames: true },
          (error, archive) => {
            if (error || !archive) {
              reject(new Error('INVALID_XLSX'));
              return;
            }
            let entryCount = 0,
              expanded = 0,
              actual = 0;
            const fail = () => {
              archive.close();
              reject(new Error('INVALID_XLSX'));
            };
            archive.on('error', fail);
            archive.on('end', resolve);
            archive.on('entry', (entry: import('yauzl').Entry) => {
              expanded += entry.uncompressedSize;
              if (
                ++entryCount > 2000 ||
                expanded > 16 * 1024 * 1024 ||
                entry.uncompressedSize > 4 * 1024 * 1024 ||
                entry.generalPurposeBitFlag & 1 ||
                /vbaProject|externalLinks/i.test(entry.fileName)
              ) {
                fail();
                return;
              }
              if (
                !/^(?:xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/sheet\d+\.xml))$/.test(
                  entry.fileName,
                )
              ) {
                archive.readEntry();
                return;
              }
              archive.openReadStream(entry, (err, stream) => {
                if (err || !stream) {
                  fail();
                  return;
                }
                const buffers: Buffer[] = [];
                stream.on('error', fail);
                stream.on('data', (buffer: Buffer) => {
                  actual += buffer.length;
                  if (actual > 16 * 1024 * 1024) {
                    stream.destroy();
                    fail();
                  } else buffers.push(buffer);
                });
                stream.on('end', () => {
                  if (entries.has(entry.fileName)) {
                    fail();
                    return;
                  }
                  entries.set(entry.fileName, Buffer.concat(buffers));
                  archive.readEntry();
                });
              });
            });
            archive.readEntry();
          },
        );
      });
      const xml = (
        filename: string,
        handlers: {
          open?: (tag: import('saxes').SaxesTagPlain) => void;
          text?: (text: string) => void;
          close?: (tag: import('saxes').SaxesTagPlain) => void;
        },
      ) => {
        const buffer = entries.get(filename);
        if (!buffer) throw new Error('INVALID_XLSX');
        const parser = new SaxesParser({ xmlns: false });
        parser.on('doctype', () => {
          throw new Error('INVALID_XLSX');
        });
        parser.on('opentag', (tag) => handlers.open?.(tag));
        parser.on('text', (text) => handlers.text?.(text));
        parser.on('cdata', (text) => handlers.text?.(text));
        parser.on('closetag', (tag) => handlers.close?.(tag));
        parser.write(utf8(buffer)).close();
      };
      const relationships = new Map<string, string>();
      xml('xl/_rels/workbook.xml.rels', {
        open: (tag) => {
          if (tag.name === 'Relationship') {
            if (tag.attributes.TargetMode === 'External') throw new Error('INVALID_XLSX');
            const target = tag.attributes.Target ?? '';
            if (/^(?:\/xl\/)?worksheets\/sheet\d+\.xml$/.test(target))
              relationships.set(tag.attributes.Id!, `xl/${target.replace(/^\/xl\//, '')}`);
          }
        },
      });
      const sheets: { name: string; path: string }[] = [];
      xml('xl/workbook.xml', {
        open: (tag) => {
          if (tag.name === 'sheet') {
            const path = relationships.get(tag.attributes['r:id']!);
            if (!path) throw new Error('INVALID_XLSX');
            if (!tag.attributes.name || tag.attributes.name.length > 31)
              throw new Error('INVALID_XLSX');
            sheets.push({ name: tag.attributes.name, path });
            if (sheets.length > 20) throw new Error('EXTRACTION_LIMIT');
          }
        },
      });
      const strings: string[] = [];
      let inText = false,
        value = '';
      if (entries.has('xl/sharedStrings.xml'))
        xml('xl/sharedStrings.xml', {
          open: (tag) => {
            if (tag.name === 'si') value = '';
            if (tag.name === 't') inText = true;
          },
          text: (text) => {
            if (inText) value += text;
          },
          close: (tag) => {
            if (tag.name === 't') inText = false;
            if (tag.name === 'si') {
              strings.push(value);
              if (strings.length > 100000) throw new Error('EXTRACTION_LIMIT');
            }
          },
        });
      let rows = 0;
      for (const sheet of sheets) {
        let row = 0,
          cells: string[] = [],
          type = '',
          cell = '',
          capture = false;
        xml(sheet.path, {
          open: (tag) => {
            if (tag.name === 'row') {
              row = Number(tag.attributes.r) || row + 1;
              if (!Number.isSafeInteger(row) || row < 1 || row > 1048576)
                throw new Error('INVALID_XLSX');
              cells = [];
              if (++rows > 20000) throw new Error('EXTRACTION_LIMIT');
            }
            if (tag.name === 'c') {
              type = tag.attributes.t ?? '';
              cell = '';
            }
            if (tag.name === 'v' || tag.name === 't') capture = true;
          },
          text: (text) => {
            if (capture) cell += text;
          },
          close: (tag) => {
            if (tag.name === 'v' || tag.name === 't') capture = false;
            if (tag.name === 'c') cells.push(type === 's' ? (strings[Number(cell)] ?? '') : cell);
            if (tag.name === 'row') add(cells.join(' | '), { sheet: sheet.name, row });
          },
        });
      }
    } else throw new Error('UNSUPPORTED_MATERIAL');
    return chunks;
  };
  void run()
    .then((chunks) => parentPort!.postMessage({ chunks }))
    .catch((error: unknown) => {
      const known = [
        'EXTRACTION_LIMIT',
        'INVALID_XLSX',
        'NO_TEXT_LAYER',
        'PARSER_UNAVAILABLE',
        'PDF_EXTRACTION_FAILED',
      ];
      parentPort!.postMessage({
        error:
          error instanceof Error && known.includes(error.message)
            ? error.message
            : 'EXTRACTION_FAILED',
      });
    });
  /* eslint-enable @typescript-eslint/no-require-imports */
}
