import type { CompileDiagnostic, CompileInputFile } from '../domain/compilation';

export function typstDiagnostics(
  stderr: string,
  files: readonly CompileInputFile[],
): CompileDiagnostic[] {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const diagnostics: CompileDiagnostic[] = [];
  for (const line of stderr.split('\n')) {
    const match = /^(?:(.*?):(\d+):(\d+): )?(error|warning): (.*)$/.exec(line);
    if (!match) continue;
    const path = match[1]?.replace(/^\/input\//, '');
    const file = path ? byPath.get(path) : undefined;
    const message = match[5]!
      .replace(/(^|[\s"'(])\/[^\s"'<>),;]+/g, '$1[private path]')
      .slice(0, 2000);
    diagnostics.push({
      fileId: file?.fileId ?? null,
      path: file?.path ?? null,
      severity: match[4] as 'error' | 'warning',
      message,
      range: file ? diagnosticPoint(file.content, Number(match[2]), Number(match[3])) : null,
    });
    if (diagnostics.length === 100) break;
  }
  return diagnostics;
}

// Typst 0.14's short diagnostics use 1-based Unicode-scalar columns, not byte or UTF-16 columns.
function diagnosticPoint(bytes: Buffer, line: number, column: number): CompileDiagnostic['range'] {
  const text = bytes.toString('utf8');
  if (
    !Buffer.from(text).equals(bytes) ||
    !Number.isSafeInteger(line) ||
    !Number.isSafeInteger(column) ||
    line < 1 ||
    column < 1
  )
    return null;
  const hasBom = text.startsWith('\uFEFF');
  const sourceLine = (hasBom ? text.slice(1) : text).split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/)[
    line - 1
  ];
  if (sourceLine === undefined) return null;
  const scalars = [...sourceLine];
  if (column - 1 > scalars.length) return null;
  const start = {
    line: line - 1,
    character: scalars.slice(0, column - 1).join('').length + (hasBom && line === 1 ? 1 : 0),
  };
  // CLI provides only a start location: represent an exact point without inventing an end span.
  return { start, end: { ...start } };
}
