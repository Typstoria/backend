import { createHash } from 'node:crypto';
import {
  BadRequestException,
  UnprocessableEntityException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { z } from 'zod';
import {
  applyTextChanges,
  normalizedProjectPath,
  validateText,
} from '../projects/domain/text-changes';
import { validateResourceFile } from '../files/domain/resource-file';
import { validateMaterialFile } from '../context/material-file';
import {
  bundleAnnotationsSchema,
  validateAnnotationPaths,
  type BundleAnnotation,
} from './bundle-annotations';
import { readZip, writeZip, type ArchiveEntry, MAX_EXPANDED_BYTES } from './zip';

export const MANIFEST_PATH = '.typstoria/transfer.json';
export const CONTEXT_PATH = '.typstoria/context.txt';
export const ANNOTATIONS_PATH = '.typstoria/annotations.json';
export interface BundleFile {
  path: string;
  contentKind: 'text' | 'binary';
  mediaType: string;
  bytes: Buffer;
}
export interface BundleMaterial {
  filename: string;
  name: string;
  mediaType: string;
  bytes: Buffer;
}
export interface TransferBundle {
  directories?: string[];
  entrypoint: string;
  contextText: string;
  files: BundleFile[];
  materials: BundleMaterial[];
  annotations?: BundleAnnotation[];
}
export type TransferProfile = 'document' | 'project';
const metadata = z.strictObject({
  path: z.string().min(1).max(1024),
  contentKind: z.enum(['text', 'binary']),
  mediaType: z.string().max(100),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const manifestFields = {
  format: z.literal('typstoria'),
  profile: z.enum(['document', 'project']),
  entrypoint: z.string().min(1).max(1024),
  files: z.array(metadata).min(1).max(500),
  directories: z.array(z.string().min(1).max(1024)).max(500).optional(),
  materials: z
    .array(
      z.strictObject({
        path: z.string().max(1024),
        filename: z.string().min(1).max(255),
        name: z
          .string()
          .min(1)
          .max(255)
          .regex(/^\P{Cc}+$/u),
        mediaType: z.string().max(100),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    )
    .max(50)
    .optional(),
};
const sidecar = (path: string) =>
  z.strictObject({ path: z.literal(path), sha256: metadata.shape.sha256 });
const manifestSchema = z.discriminatedUnion('version', [
  z.strictObject({
    ...manifestFields,
    version: z.literal(1),
    contextText: z.string().max(1048576).optional(),
  }),
  z.strictObject({
    ...manifestFields,
    version: z.literal(2),
    profile: z.literal('project'),
    context: sidecar(CONTEXT_PATH).optional(),
    annotations: sidecar(ANNOTATIONS_PATH),
  }),
]);
export const contentHash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function invalid(message: string): never {
  throw new BadRequestException({ code: 'INVALID_TRANSFER_MANIFEST', message });
}
export function utf8(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new BadRequestException('Text files must contain valid UTF-8');
  }
}

export async function importBundle(
  archive: Buffer,
  entrypointOverride?: string,
): Promise<TransferBundle> {
  let entries = await readZip(archive);
  if (!entries.some((entry) => entry.path === MANIFEST_PATH)) {
    const wrapper = entries
      .find((entry) => entry.path.slice(entry.path.indexOf('/') + 1) === MANIFEST_PATH)
      ?.path.split('/')[0];
    if (wrapper && entries.every((entry) => entry.path.startsWith(wrapper + '/')))
      entries = entries.map((entry) => ({ ...entry, path: entry.path.slice(wrapper.length + 1) }));
  }
  const byPath = new Map(entries.map((e) => [e.path, e.bytes]));
  const manifestBytes = byPath.get(MANIFEST_PATH);
  let specs: {
    path: string;
    contentKind?: 'text' | 'binary';
    mediaType?: string;
    sha256?: string;
  }[];
  let contextText = '',
    entrypoint = entrypointOverride;
  const materials: BundleMaterial[] = [];
  let directories: string[] = [];
  let annotations: BundleAnnotation[] | undefined;
  const used = new Set<string>();
  if (manifestBytes) {
    if (manifestBytes.length > 2 * 1024 * 1024) invalid('Manifest is limited to 2 MiB');
    let json: unknown;
    try {
      json = JSON.parse(utf8(manifestBytes));
    } catch {
      invalid('Manifest must be valid UTF-8 JSON');
    }
    const parsed = manifestSchema.safeParse(json);
    if (!parsed.success) invalid('Unsupported or malformed transfer manifest');
    const manifest = parsed.data;
    if (
      entrypointOverride !== undefined &&
      normalizedProjectPath(entrypointOverride) !== normalizedProjectPath(manifest.entrypoint)
    )
      invalid('Entrypoint override conflicts with the manifest');
    entrypoint = manifest.entrypoint;
    if (manifest.version === 1) {
      contextText = manifest.contextText ?? '';
    } else {
      const readSidecar = ({ path, sha256 }: { path: string; sha256: string }) => {
        const bytes = byPath.get(path);
        if (!bytes || contentHash(bytes) !== sha256)
          invalid('Project metadata is missing or its hash does not match');
        used.add(path);
        return utf8(bytes);
      };
      if (manifest.context) contextText = readSidecar(manifest.context);
      else if (manifest.materials?.length) invalid('Materials require a context section');
      const notes = readSidecar(manifest.annotations);
      let json: unknown;
      try {
        json = JSON.parse(notes);
      } catch {
        invalid('Annotations must be valid JSON');
      }
      const parsed = bundleAnnotationsSchema.safeParse(json);
      if (!parsed.success) invalid('Invalid project annotations');
      annotations = parsed.data;
    }
    directories = [...new Set((manifest.directories ?? []).map(normalizedProjectPath))].sort();
    used.add(MANIFEST_PATH);
    if (manifest.profile === 'document' && (contextText || (manifest.materials?.length ?? 0) > 0))
      invalid('Document profile cannot include context or materials');
    specs = manifest.files;
    for (const item of manifest.materials ?? []) {
      if (!/^\.typstoria\/materials\/\d{1,3}$/.test(item.path) || used.has(item.path))
        invalid('Invalid or duplicate material archive path');
      const bytes = byPath.get(item.path);
      if (!bytes || contentHash(bytes) !== item.sha256)
        invalid('Material is missing or its hash does not match');
      const detected = validateMaterialFile({
        originalname: item.filename,
        mimetype: item.mediaType,
        buffer: bytes,
        size: bytes.length,
      });
      if (detected.mediaType !== item.mediaType) invalid('Material format does not match manifest');
      materials.push({
        filename: detected.filename,
        name: item.name,
        mediaType: detected.mediaType,
        bytes,
      });
      used.add(item.path);
    }
  } else specs = entries.map((e) => ({ path: e.path }));
  const files: BundleFile[] = [];
  const paths = new Set<string>();
  for (const spec of specs) {
    const path = normalizedProjectPath(spec.path);
    if (paths.has(path) || used.has(path)) invalid('Duplicate file path');
    paths.add(path);
    used.add(path);
    const bytes = byPath.get(path);
    if (!bytes) invalid('File listed in manifest is missing');
    if (spec.sha256 !== undefined && contentHash(bytes) !== spec.sha256)
      invalid('File hash does not match manifest');
    const binary =
      spec.contentKind === 'binary' ||
      (spec.contentKind === undefined &&
        /\.(?:png|jpe?g|gif|webp|pdf|ttf|otf|woff2?)$/i.test(path));
    if (binary) {
      const detected = await validateResourceFile({
        originalname: path.split('/').at(-1)!,
        mimetype: spec.mediaType ?? 'application/octet-stream',
        buffer: bytes,
        size: bytes.length,
      });
      files.push({ path, bytes, contentKind: 'binary', mediaType: detected.mediaType });
    } else {
      const text = utf8(bytes);
      validateText(text);
      files.push({ path, bytes, contentKind: 'text', mediaType: 'text/plain; charset=utf-8' });
    }
  }
  if (entries.some((e) => !used.has(e.path))) invalid('Archive contains unlisted files');
  const candidates = files.filter((f) => f.contentKind === 'text' && f.path.endsWith('.typ'));
  if (entrypoint === undefined) {
    if (candidates.length !== 1)
      throw new UnprocessableEntityException({
        code: 'ENTRYPOINT_REQUIRED',
        message: 'Select entrypoint explicitly when an archive has zero or multiple .typ files',
        details: { candidates: candidates.map((f) => f.path) },
      });
    entrypoint = candidates[0]!.path;
  }
  const bundle = {
    entrypoint: normalizedProjectPath(entrypoint),
    files,
    materials,
    contextText,
    ...(annotations ? { annotations } : {}),
    ...(directories.length ? { directories } : {}),
  };
  validateBundle(bundle);
  return bundle;
}

export function validateBundle(bundle: TransferBundle): void {
  validateText(bundle.contextText);
  const files = bundle.files.map((f, i) => ({
    fileId: -(i + 1),
    path: f.path,
    contentKind: f.contentKind,
    mediaType: f.mediaType,
    blobId: null,
    sha256: contentHash(f.bytes),
    sizeBytes: f.bytes.length,
  }));
  applyTextChanges(
    { mainFileId: 0, contextText: bundle.contextText, files, directories: bundle.directories },
    [{ type: 'setEntrypoint', path: bundle.entrypoint }],
  );
  if (bundle.annotations) {
    const textPaths = new Set(
      bundle.files.filter((file) => file.contentKind === 'text').map((file) => file.path),
    );
    if (
      !bundleAnnotationsSchema.safeParse(bundle.annotations).success ||
      !validateAnnotationPaths(bundle.annotations, textPaths)
    )
      invalid('Invalid project annotations or annotation paths');
  }
  const total =
    bundle.files.reduce((s, f) => s + f.bytes.length, Buffer.byteLength(bundle.contextText)) +
    bundle.materials.reduce((s, m) => s + m.bytes.length, 0) +
    (bundle.annotations ? annotationBytes(bundle.annotations).length : 0);
  if (total > MAX_EXPANDED_BYTES || bundle.materials.length > 50)
    throw new PayloadTooLargeException({
      code: 'ARCHIVE_LIMIT',
      message: 'Transfer content is limited to 64 MiB / 50 materials',
    });
}

function annotationBytes(annotations: BundleAnnotation[]) {
  // Fixed property order keeps transfers stable after a round trip through PostgreSQL jsonb.
  return Buffer.from(JSON.stringify(bundleAnnotationsSchema.parse(annotations), null, 2) + '\n');
}

export function bundleEntries(
  bundle: TransferBundle,
  profile: TransferProfile,
  includeContext = profile === 'project',
): ArchiveEntry[] {
  const selected = {
    ...bundle,
    contextText: includeContext ? bundle.contextText : '',
    materials: includeContext ? bundle.materials : [],
    annotations: profile === 'project' ? bundle.annotations : undefined,
  };
  validateBundle(selected);
  const entries: ArchiveEntry[] = selected.files.map((f) => ({ path: f.path, bytes: f.bytes }));
  const materials = selected.materials.map((m, index) => {
    const path = `.typstoria/materials/${index}`;
    entries.push({ path, bytes: m.bytes });
    return {
      path,
      filename: m.filename,
      name: m.name,
      mediaType: m.mediaType,
      sha256: contentHash(m.bytes),
    };
  });
  const addSidecar = (path: string, bytes: Buffer) => {
    entries.push({ path, bytes });
    return { path, sha256: contentHash(bytes) };
  };
  const manifest = {
    format: 'typstoria',
    profile,
    entrypoint: selected.entrypoint,
    ...(selected.directories?.length ? { directories: [...selected.directories].sort() } : {}),
    files: selected.files.map((f) => ({
      path: f.path,
      contentKind: f.contentKind,
      mediaType: f.mediaType,
      sha256: contentHash(f.bytes),
    })),
    ...(selected.annotations
      ? {
          version: 2,
          annotations: addSidecar(ANNOTATIONS_PATH, annotationBytes(selected.annotations)),
          ...(includeContext
            ? { context: addSidecar(CONTEXT_PATH, Buffer.from(selected.contextText)), materials }
            : {}),
        }
      : {
          version: 1,
          ...(includeContext ? { contextText: selected.contextText, materials } : {}),
        }),
  };
  entries.push({ path: MANIFEST_PATH, bytes: Buffer.from(JSON.stringify(manifest)) });
  return entries;
}

export async function exportBundle(
  bundle: TransferBundle,
  profile: TransferProfile,
  includeContext = profile === 'project',
): Promise<Buffer> {
  return writeZip(bundleEntries(bundle, profile, includeContext));
}
