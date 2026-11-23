import { locateAnchor, splitsSurrogate, type TextAnchor } from './annotation-policy';
const anchor: TextAnchor = {
  fileId: 1,
  start: 4,
  end: 9,
  quote: 'hello',
  prefix: 'one ',
  suffix: ' two',
};
it('keeps exact unchanged selection and relocates a unique quote after edits', () => {
  expect(locateAnchor(anchor, 'one hello two', true)).toEqual({
    state: 'attached',
    start: 4,
    end: 9,
  });
  expect(locateAnchor(anchor, 'intro one hello two', false)).toEqual({
    state: 'attached',
    start: 10,
    end: 15,
  });
  expect(locateAnchor(anchor, 'hello somewhere', false)).toEqual({
    state: 'attached',
    start: 0,
    end: 5,
  });
});
it('uses context to disambiguate and never chooses an arbitrary repeated quote', () => {
  expect(locateAnchor(anchor, 'hello one hello two', false)).toEqual({
    state: 'attached',
    start: 10,
    end: 15,
  });
  expect(locateAnchor(anchor, 'one hello two one hello two', false).state).toBe('outdated');
  expect(locateAnchor(anchor, 'changed', false).state).toBe('outdated');
  expect(locateAnchor(anchor, undefined, false).state).toBe('orphaned');
});
it('recognizes UTF-16 surrogate boundaries', () => {
  expect(splitsSurrogate('a😀b', 2)).toBe(true);
  expect(splitsSurrogate('a😀b', 1)).toBe(false);
  expect(splitsSurrogate('a😀b', 3)).toBe(false);
});

it('does not attach after an incomplete ambiguity scan', () => {
  const target = { fileId: 1, start: 1, end: 2, quote: 'x', prefix: 'a', suffix: 'b' };
  expect(locateAnchor(target, 'axb' + 'x'.repeat(10001) + 'axb', false).state).toBe('outdated');
});
