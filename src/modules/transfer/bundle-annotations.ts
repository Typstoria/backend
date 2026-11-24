import { z } from 'zod';
import { normalizedProjectPath } from '../projects/domain/text-changes';

const text = (min: number, max: number) =>
  z
    .string()
    .max(max * 2)
    .refine((value) => {
      const length = [...value].length;
      return (
        length >= min &&
        length <= max &&
        Buffer.from(value, 'utf8').toString('utf8') === value &&
        !value.includes('\0')
      );
    });

const annotation = z.strictObject({
  path: z.string().min(1).max(1024),
  orphaned: z.boolean(),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  anchor: z
    .strictObject({
      start: z.number().int().min(0).max(1048576),
      end: z.number().int().min(1).max(1048576),
      quote: text(1, 2000),
      prefix: text(0, 80),
      suffix: text(0, 80),
    })
    .refine((anchor) => anchor.end - anchor.start === anchor.quote.length),
  body: text(1, 5000),
  status: z.enum(['active', 'resolved']),
  createdAt: z.iso.datetime({ precision: 3 }),
});

export const bundleAnnotationsSchema = z.array(annotation).max(1000);
export type BundleAnnotation = z.infer<typeof annotation>;

export function validateAnnotationPaths(annotations: BundleAnnotation[], textPaths: Set<string>) {
  return annotations.every(
    ({ path, orphaned }) =>
      normalizedProjectPath(path) === path && (orphaned || textPaths.has(path)),
  );
}
