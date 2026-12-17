import { constants } from 'node:fs';
import { type FileHandle, open, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import sharp from 'sharp';
import { guessMime } from './workspace-file-read.js';

/** Shared MIME facts also drive opening and catalogue projections. */
export function workspaceReferenceMime(path: string): string {
  return guessMime(path);
}

async function readZipSlice(file: FileHandle, position: number, length: number): Promise<Buffer | null> {
  const bytes = Buffer.alloc(length);
  return (await file.read(bytes, 0, length, position)).bytesRead === length ? bytes : null;
}

/** Only OOXML's small producer metadata is inspected; no conversion, extraction or execution. */
async function officePages(path: string): Promise<{ pageCount?: number; pageUnit?: 'pages' | 'slides' | 'sheets' }> {
  const extension = extname(path).toLowerCase();
  if (!['.pptx', '.docx', '.xlsx'].includes(extension)) return {};
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 32 * 1024 * 1024 || info.size < 22) return {};
    const tailStart = Math.max(0, info.size - 65557);
    const tail = await readZipSlice(file, tailStart, info.size - tailStart);
    if (!tail) return {};
    let eocd = tail.length - 22;
    for (; eocd >= 0; eocd--) if (tail.readUInt32LE(eocd) === 0x06054b50) break;
    if (eocd < 0) return {};

    const readSlice = (position: number, length: number) =>
      position >= tailStart
        ? tail.subarray(position - tailStart, position - tailStart + length)
        : readZipSlice(file, position, length);

    // Only the ZIP directory and the selected producer metadata member are required.
    const count = tail.readUInt16LE(eocd + 10);
    const directorySize = tail.readUInt32LE(eocd + 12);
    const directoryStart = tail.readUInt32LE(eocd + 16);
    if (directoryStart + directorySize > tailStart + eocd) return {};
    const directory = await readSlice(directoryStart, directorySize);
    if (!directory) return {};
    let offset = 0;
    for (let index = 0; index < Math.min(count, 10000) && offset + 46 <= directory.length; index++) {
      if (directory.readUInt32LE(offset) !== 0x02014b50) return {};
      const length = directory.readUInt16LE(offset + 28),
        extra = directory.readUInt16LE(offset + 30),
        comment = directory.readUInt16LE(offset + 32);
      const name = directory.subarray(offset + 46, offset + 46 + length).toString('utf8');
      if (name === (extension === '.xlsx' ? 'xl/workbook.xml' : 'docProps/app.xml')) {
        const compressed = directory.readUInt32LE(offset + 20);
        const uncompressed = directory.readUInt32LE(offset + 24);
        const local = directory.readUInt32LE(offset + 42);
        if (compressed > 65536 || uncompressed > 65536 || local + 30 > directoryStart) return {};
        const header = await readSlice(local, 30);
        if (!header || header.readUInt32LE(0) !== 0x04034b50) return {};
        const start = local + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
        if (start + compressed > directoryStart) return {};
        const content = await readSlice(start, compressed);
        if (!content) return {};
        const method = directory.readUInt16LE(offset + 10);
        const xml = (
          method === 8 ? inflateRawSync(content, { maxOutputLength: 65536 }) : method === 0 ? content : Buffer.alloc(0)
        ).toString('utf8');
        if (extension === '.xlsx') {
          const sheets = /<(?:\w+:)?sheets\b[^>]*>([\s\S]*?)<\/(?:\w+:)?sheets>/.exec(xml)?.[1];
          return sheets !== undefined
            ? { pageCount: [...sheets.matchAll(/<(?:\w+:)?sheet\b/g)].length, pageUnit: 'sheets' }
            : {};
        }
        const tag = extension === '.pptx' ? 'Slides' : 'Pages';
        const value = tag ? new RegExp(`<${tag}>\\s*(\\d+)\\s*</${tag}>`).exec(xml)?.[1] : undefined;
        return value && Number.isSafeInteger(Number(value))
          ? { pageCount: Number(value), pageUnit: extension === '.pptx' ? 'slides' : 'pages' }
          : {};
      }
      offset += 46 + length + extra + comment;
    }
    return {};
  } finally {
    await file.close();
  }
}

export async function readWorkspaceFileMetadata(path: string) {
  const info = await stat(path);
  const mime = info.isDirectory() ? 'inode/directory' : workspaceReferenceMime(path);
  return {
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    mime,
    ...(info.isFile() && mime.startsWith('image/') ? await imageDimensions(path).catch(() => ({})) : {}),
    ...(info.isFile() ? await officePages(path).catch(() => ({})) : {}),
  };
}

/** Read a bounded header through the same no-follow file boundary; never decode pixels. */
async function imageDimensions(path: string): Promise<{ width?: number; height?: number }> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile()) return {};
    const header = Buffer.alloc(Math.min(info.size, 256 * 1024));
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    const { width, height } = await sharp(header.subarray(0, bytesRead)).metadata();
    return width && height ? { width, height } : {};
  } finally {
    await file.close();
  }
}
