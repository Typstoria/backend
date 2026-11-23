import { checkPosition, editorUri, internalUri, publicLspResult } from './editor-policy';
it('validates UTF-16 positions without splitting surrogate pairs or CRLF line ends', () => {
  expect(checkPosition('a😀b\r\nnext', { line: 0, character: 3 })).toEqual({
    line: 0,
    character: 3,
  });
  expect(() => checkPosition('a😀b', { line: 0, character: 2 })).toThrow();
  expect(() => checkPosition('text', { line: 1, character: 0 })).toThrow();
  expect(() => checkPosition('a\r\nb', { line: 0, character: 2 })).toThrow();
});
it('maps only known workspace locations and drops external definitions', () => {
  const uri = internalUri('chapters/текст.typ'),
    mapped = editorUri('session', 5);
  expect(
    publicLspResult(
      [
        { targetUri: uri, targetRange: { start: { line: 0, character: 1 } } },
        { targetUri: 'file:///etc/passwd' },
      ],
      new Map([[uri, mapped]]),
    ),
  ).toEqual([{ targetUri: mapped, targetRange: { start: { line: 0, character: 1 } } }]);
});
