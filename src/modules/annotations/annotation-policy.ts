export interface TextAnchor {
  fileId: number;
  start: number;
  end: number;
  quote: string;
  prefix: string;
  suffix: string;
}
export type AnnotationChange =
  | { type: 'createAnnotation'; anchor: TextAnchor; body: string }
  | { type: 'resolveAnnotation'; annotationId: number; expectedAnnotationVersion: number };
export interface AnchorPosition {
  state: 'attached' | 'outdated' | 'orphaned';
  start: number | null;
  end: number | null;
}
export function locateAnchor(
  anchor: TextAnchor,
  text: string | undefined,
  unchanged: boolean,
): AnchorPosition {
  if (text === undefined) return { state: 'orphaned', start: null, end: null };
  const attached = (start: number): AnchorPosition => ({
    state: 'attached',
    start,
    end: start + anchor.quote.length,
  });
  if (unchanged && text.slice(anchor.start, anchor.end) === anchor.quote)
    return attached(anchor.start);
  let index = text.indexOf(anchor.quote),
    found = -1,
    count = 0,
    raw = -1,
    rawCount = 0;
  while (index !== -1) {
    raw = index;
    rawCount++;
    if (
      (!anchor.prefix ||
        text.slice(Math.max(0, index - anchor.prefix.length), index) === anchor.prefix) &&
      (!anchor.suffix ||
        text.slice(
          index + anchor.quote.length,
          index + anchor.quote.length + anchor.suffix.length,
        ) === anchor.suffix)
    ) {
      found = index;
      count++;
    }
    if (rawCount > 10_000) return { state: 'outdated', start: null, end: null };
    index = text.indexOf(anchor.quote, index + 1);
  }
  if (count === 1) return attached(found);
  if (count === 0 && rawCount === 1) return attached(raw);
  return { state: 'outdated', start: null, end: null };
}
export function splitsSurrogate(text: string, index: number): boolean {
  return (
    index > 0 &&
    index < text.length &&
    /[\uD800-\uDBFF]/.test(text[index - 1]!) &&
    /[\uDC00-\uDFFF]/.test(text[index]!)
  );
}
