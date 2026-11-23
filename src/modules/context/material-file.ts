import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import type { UploadedResource } from '../files/domain/resource-file';

const formats: Record<string, string> = {
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
export function validateMaterialFile(file: UploadedResource | undefined): {
  filename: string;
  mediaType: string;
} {
  if (!file || !file.buffer.length)
    throw new BadRequestException('Select a nonempty material file');
  if (file.buffer.length > 10 * 1024 * 1024)
    throw new PayloadTooLargeException('Materials are limited to 10 MiB');
  const filename = file.originalname.normalize('NFC');
  const ext = filename.split('.').at(-1)!.toLowerCase(),
    mediaType = formats[ext];
  if (
    !mediaType ||
    filename.length > 255 ||
    filename.includes('/') ||
    filename.includes('\\') ||
    /\p{Cc}/u.test(filename)
  )
    throw new BadRequestException(
      'Supported materials: UTF-8 TXT, MD, CSV, PDF and XLSX; use a plain filename',
    );
  if (ext === 'pdf' && !file.buffer.subarray(0, 5).equals(Buffer.from('%PDF-')))
    throw new BadRequestException('Invalid PDF signature');
  if (ext === 'xlsx' && !file.buffer.subarray(0, 4).equals(Buffer.from([80, 75, 3, 4])))
    throw new BadRequestException('Invalid XLSX signature');
  if (['txt', 'md', 'csv'].includes(ext)) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(file.buffer);
    } catch {
      throw new BadRequestException('Text materials must be UTF-8');
    }
    if (file.buffer.includes(0)) throw new BadRequestException('Text material contains NUL bytes');
  }
  return { filename, mediaType };
}
