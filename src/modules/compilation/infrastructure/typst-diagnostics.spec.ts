import { typstDiagnostics } from './typst-diagnostics';

it('maps snapshot paths and scalar columns to UTF-16 points and redacts host paths', () => {
  const files = [{ fileId: 7, path: 'src/головний.typ', content: Buffer.from('Текст 😀') }];
  expect(
    typstDiagnostics(
      '/input/src/головний.typ:1:7: error: cannot read "/home/owner/secret"\nwarning: optional font unavailable\n/home/private.typ:2:1: error: hidden',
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
    'main.typ:1:3: error: bad\nmain.typ:2:1: error: second\nmain.typ:1:0: error: first\nmain.typ:1:999: error: outside\nmain.typ:0:1: error: invalid',
    files,
  );
  expect(diagnostics.map((d) => d.range)).toEqual([
    { start: { line: 0, character: 4 }, end: { line: 0, character: 4 } },
    { start: { line: 1, character: 1 }, end: { line: 1, character: 1 } },
    { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
    null,
    null,
  ]);
});

it.each([
  ['ASCII', '#let x = arg_undefined()', 9],
  ['Unicode with emoji', 'Ї😀#let x = arg_undefined()', 11],
  ['UTF-8 BOM', '\uFEFF#let x = arg_undefined()', 9],
] as const)('points at the unknown identifier for %s (BUG-001)', (_label, content, column) => {
  const [diagnostic] = typstDiagnostics(
    `main.typ:1:${column}: error: unknown variable: arg_undefined`,
    [{ fileId: 1, path: 'main.typ', content: Buffer.from(content) }],
  );
  const point = { line: 0, character: content.indexOf('arg_undefined') };
  expect(diagnostic?.range).toEqual({ start: point, end: point });
});

it('bounds diagnostic count and message size', () => {
  const result = typstDiagnostics(
    Array.from({ length: 101 }, () => `error: ${'x'.repeat(3000)}`).join('\n'),
    [],
  );
  expect(result).toHaveLength(100);
  expect(result[0]!.message).toHaveLength(2000);
});
