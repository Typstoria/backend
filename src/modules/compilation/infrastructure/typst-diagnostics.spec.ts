import { typstDiagnostics } from './typst-diagnostics';

it('maps snapshot paths and scalar columns to UTF-16 points and redacts host paths', () => {
  const files = [{ fileId: 7, path: 'src/головний.typ', content: Buffer.from('Текст 😀') }];
  expect(
    typstDiagnostics(
      '/input/src/головний.typ:1:8: error: cannot read "/home/owner/secret"\nwarning: optional font unavailable\n/home/private.typ:2:1: error: hidden',
      files,
    ),
  ).toEqual([
    {
      fileId: 7,
      path: 'src/головний.typ',
      severity: 'error',
      message: 'cannot read "[private path]"',
      range: { start: { line: 0, character: 8 }, end: { line: 0, character: 8 } },
    },
    {
      fileId: null,
      path: null,
      severity: 'warning',
      message: 'optional font unavailable',
      range: null,
    },
    { fileId: null, path: null, severity: 'error', message: 'hidden', range: null },
  ]);
});

it('handles emoji, CRLF and malformed or unknown coordinates without inventing spans', () => {
  const files = [{ fileId: 1, path: 'main.typ', content: Buffer.from('а😀#bad\r\nдруга') }];
  const diagnostics = typstDiagnostics(
    'main.typ:1:4: error: bad\nmain.typ:2:2: error: second\nmain.typ:1:999: error: outside\nmain.typ:0:1: error: invalid',
    files,
  );
  expect(diagnostics.map((d) => d.range)).toEqual([
    { start: { line: 0, character: 4 }, end: { line: 0, character: 4 } },
    { start: { line: 1, character: 1 }, end: { line: 1, character: 1 } },
    null,
    null,
  ]);
});

it('bounds diagnostic count and message size', () => {
  const result = typstDiagnostics(
    Array.from({ length: 101 }, () => `error: ${'x'.repeat(3000)}`).join('\n'),
    [],
  );
  expect(result).toHaveLength(100);
  expect(result[0]!.message).toHaveLength(2000);
});
