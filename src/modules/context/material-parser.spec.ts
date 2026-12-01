import { extractMaterial } from './material-parser';
import { pdfFixture, workbookEntries, zipFixture } from '../../../test/fixtures/materials';

describe('bounded material extraction', () => {
  it('preserves text lines and CSV rows including quoted multiline cells', async () => {
    expect(await extractMaterial(Buffer.from('перший\n\nтретій'), 'notes.txt')).toEqual([
      { index: 0, text: 'перший', line: 1 },
      { index: 1, text: 'третій', line: 3 },
    ]);
    expect(await extractMaterial(Buffer.from('title,value\n"two\nlines",42'), 'data.csv')).toEqual([
      { index: 0, text: 'title | value', row: 1 },
      { index: 1, text: 'two\nlines | 42', row: 2 },
    ]);
  });
  it('reads spreadsheet cached values and inline/shared strings, without calculating formulas', async () => {
    expect(await extractMaterial(zipFixture(workbookEntries), 'data.xlsx')).toEqual([
      { index: 0, text: 'Revenue | 2 | Cached', sheet: 'Budget', row: 2 },
    ]);
  });
  it('rejects XML entities, external relationships, macros, traversal and expanded-size bombs', async () => {
    await expect(
      extractMaterial(
        zipFixture({
          ...workbookEntries,
          'xl/sharedStrings.xml':
            '<!DOCTYPE s [<!ENTITY x SYSTEM "file:///etc/passwd">]><sst><si><t>&x;</t></si></sst>',
        }),
        'bad.xlsx',
      ),
    ).rejects.toThrow('INVALID_XLSX');
    await expect(
      extractMaterial(
        zipFixture({
          ...workbookEntries,
          'xl/_rels/workbook.xml.rels':
            '<Relationships><Relationship Id="rId1" TargetMode="External" Target="https://example.test"/></Relationships>',
        }),
        'bad.xlsx',
      ),
    ).rejects.toThrow('INVALID_XLSX');
    await expect(
      extractMaterial(zipFixture({ ...workbookEntries, 'xl/vbaProject.bin': 'macro' }), 'bad.xlsx'),
    ).rejects.toThrow('INVALID_XLSX');
    await expect(
      extractMaterial(zipFixture({ ...workbookEntries, '../escape': 'bad' }), 'bad.xlsx'),
    ).rejects.toThrow('INVALID_XLSX');
    const bomb = zipFixture({ 'xl/workbook.xml': 'x' });
    bomb.writeUInt32LE(32 * 1024 * 1024, bomb.indexOf(Buffer.from([80, 75, 1, 2])) + 24);
    await expect(extractMaterial(bomb, 'bad.xlsx')).rejects.toThrow('INVALID_XLSX');
  });
  it('fails explicitly on invalid UTF-8, malformed files and oversized extraction output', async () => {
    await expect(extractMaterial(Buffer.from([255]), 'bad.txt')).rejects.toThrow(
      'EXTRACTION_FAILED',
    );
    await expect(extractMaterial(Buffer.from('bad'), 'bad.xlsx')).rejects.toThrow('INVALID_XLSX');
    await expect(extractMaterial(Buffer.alloc(2 * 1024 * 1024 + 1, 97), 'big.txt')).rejects.toThrow(
      'EXTRACTION_LIMIT',
    );
  });
  it('extracts PDF page provenance through the isolated parser and reports no text layer', async () => {
    expect(await extractMaterial(pdfFixture(['First page', 'Second page']), 'pages.pdf')).toEqual([
      { index: 0, text: expect.stringContaining('First page'), page: 1 },
      { index: 1, text: expect.stringContaining('Second page'), page: 2 },
    ]);
    await expect(extractMaterial(pdfFixture(['']), 'scan.pdf')).rejects.toThrow('NO_TEXT_LAYER');
  });
});
