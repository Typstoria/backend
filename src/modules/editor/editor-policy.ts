import { BadRequestException, ConflictException } from '@nestjs/common';
import { splitsSurrogate } from '../annotations/annotation-policy';
export const editorUri = (sessionId: string, fileId: number) =>
  `typstoria://editor/${sessionId}/files/${fileId}`;
export const internalUri = (path: string) =>
  'file:///input/' + path.split('/').map(encodeURIComponent).join('/');
export const staleDocument = () =>
  new ConflictException({
    code: 'DOCUMENT_VERSION_CONFLICT',
    message: 'Read the current document version before applying this result',
  });
export function checkPosition(
  content: string,
  position: { line: number; character: number } | undefined,
) {
  if (
    !position ||
    !Number.isInteger(position.line) ||
    !Number.isInteger(position.character) ||
    position.line < 0 ||
    position.character < 0
  )
    throw new BadRequestException('A valid UTF-16 position is required');
  const line = content.split(/\r?\n/)[position.line];
  if (
    line === undefined ||
    position.character > line.length ||
    splitsSurrogate(line, position.character)
  )
    throw new BadRequestException('Position is outside the text or splits a UTF-16 surrogate pair');
  return position;
}
export function publicLspResult(value: unknown, uris: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(value))
    return value.map((v) => publicLspResult(v, uris)).filter((v) => v !== null);
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    if (
      ['uri', 'targetUri'].some((key) => typeof object[key] === 'string' && !uris.has(object[key]))
    )
      return null;
    return Object.fromEntries(
      Object.entries(object).map(([k, v]) => [
        k,
        (k === 'uri' || k === 'targetUri') && typeof v === 'string'
          ? (uris.get(v) ?? null)
          : publicLspResult(v, uris),
      ]),
    );
  }
  return value;
}
