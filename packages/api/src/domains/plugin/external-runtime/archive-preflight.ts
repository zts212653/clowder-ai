import { createHash } from 'node:crypto';
import { type BigIntStats, constants, createReadStream } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { posix } from 'node:path';
import { type Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { ExternalPluginRuntimeError } from './types.js';

// Archive metadata, path validity and operation deadline constraints.
export const PLUGIN_ARCHIVE_BUDGET = Object.freeze({
  metadataRecordBytes: 64 * 1024,
  pathBytes: 4096,
  pathDepth: 64,
  deadlineMs: 30_000,
});

function invalid(detail: string): never {
  throw new ExternalPluginRuntimeError('PACKAGE_AUTHORITY_MISMATCH', `archive preflight limit: ${detail}`);
}

function archiveStatIdentity(value: BigIntStats): string {
  if (!value.isFile()) invalid('static package archive must be a regular file');
  return [value.dev, value.ino, value.mode, value.nlink, value.size, value.mtimeNs, value.ctimeNs].join(':');
}

export async function archiveIdentity(archive: string): Promise<string> {
  return archiveStatIdentity(await lstat(archive, { bigint: true }));
}

const decoder = new TextDecoder('utf-8', { fatal: true });
function text(bytes: Buffer): string {
  try {
    return decoder.decode(bytes);
  } catch {
    invalid('invalid UTF-8 text field');
  }
}
function field(bytes: Buffer): string {
  const end = bytes.indexOf(0);
  if (end >= 0 && bytes.subarray(end).some((byte) => byte !== 0)) invalid('ambiguous string field');
  return text(end < 0 ? bytes : bytes.subarray(0, end));
}
function octal(bytes: Buffer): number {
  const value = bytes.toString('ascii').replace(/\0.*$/s, '').trim();
  // Reject GNU base-256 and invalid/negative sizes rather than approximating them.
  if (
    bytes.some((byte) => byte > 127) ||
    !/^[0-7]*$/.test(value) ||
    !/^[0-7 ]*(?:\0[\0 ]*)?$/.test(bytes.toString('ascii'))
  )
    invalid('unsupported numeric encoding');
  const number = value ? Number.parseInt(value, 8) : 0;
  if (!Number.isSafeInteger(number)) invalid('unsafe numeric field');
  return number;
}
function pathBudget(value: string): void {
  if (Buffer.byteLength(value) > PLUGIN_ARCHIVE_BUDGET.pathBytes) invalid('path byte budget exceeded');
  if (value.split('/').length > PLUGIN_ARCHIVE_BUDGET.pathDepth) invalid('path depth budget exceeded');
  if (
    !value ||
    [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
    value.includes('\\') ||
    value.startsWith('/') ||
    value.split('/').includes('..')
  ) {
    invalid('unsafe member path');
  }
}

const inertPaxKeys = new Set([
  'mtime',
  'atime',
  'ctime',
  'uid',
  'gid',
  'uname',
  'gname',
  'comment',
  'LIBARCHIVE.xattr.com.apple.provenance',
  'SCHILY.xattr.com.apple.provenance',
]);
function paxRecord(bytes: Buffer, offset: number): { key: string; value: Buffer; end: number } {
  const space = bytes.indexOf(32, offset);
  if (space < 0) invalid('malformed PAX length');
  const digits = bytes.toString('ascii', offset, space);
  if (!/^[1-9][0-9]*$/.test(digits)) invalid('malformed PAX length');
  const length = Number(digits);
  const end = offset + length;
  if (!Number.isSafeInteger(length) || end > bytes.length || end <= space + 2 || bytes[end - 1] !== 10) {
    invalid('malformed PAX record');
  }
  const entry = bytes.subarray(space + 1, end - 1);
  const equal = entry.indexOf(61);
  if (equal <= 0) invalid('malformed PAX key');
  return { key: text(entry.subarray(0, equal)), value: entry.subarray(equal + 1), end };
}
const binaryPaxKeys = new Set(['SCHILY.xattr.com.apple.provenance', 'LIBARCHIVE.xattr.com.apple.provenance']);
function parsePax(bytes: Buffer, global: boolean): Map<string, string> {
  const values = new Map<string, string>();
  let offset = 0;
  while (offset < bytes.length) {
    const { key, value: rawValue, end } = paxRecord(bytes, offset);
    if (values.has(key)) invalid('duplicate PAX key');
    if (!inertPaxKeys.has(key) && (global || (key !== 'path' && key !== 'size'))) {
      invalid('unsupported PAX extension'); // Includes sparse maps, links and alternate path encodings.
    }
    // SCHILY xattrs carry binary values; decode only text-bearing keys. All bytes
    // remain subject to the metadata record limit. These keys cannot override size/path.
    const value = binaryPaxKeys.has(key) ? '' : text(rawValue);
    if (key === 'path') pathBudget(value);
    if (key === 'size' && (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value)))) {
      invalid('invalid PAX size');
    }
    values.set(key, value);
    offset = end;
  }
  return values;
}

function readHeader(bytes: Buffer): { name: string; type: string; size: number } {
  const expected = octal(bytes.subarray(148, 156));
  let checksum = 0;
  for (const [i, byte] of bytes.entries()) checksum += i >= 148 && i < 156 ? 32 : byte;
  if (checksum !== expected) invalid('header checksum mismatch');
  const magic = bytes.toString('ascii', 257, 263);
  if (magic !== 'ustar\0' && magic !== 'ustar ') invalid('unsupported tar format');
  const prefix = field(bytes.subarray(345, 500));
  const base = field(bytes.subarray(0, 100));
  const name = prefix ? `${prefix}/${base}` : base;
  pathBudget(name);
  return { name, type: String.fromCharCode(bytes.readUInt8(156)), size: octal(bytes.subarray(124, 136)) };
}

class TarReader {
  private buffered: Buffer = Buffer.alloc(0);
  private remaining = 0;
  private padding = 0;
  private metadataType = '';
  private metadataParts: Buffer[] = [];
  private pendingPax: Map<string, string> | undefined;
  private pendingLongPath: string | undefined;
  private zeroBlocks = 0;
  private captured: Buffer | undefined;
  private capturedBytes = 0;
  readonly files = new Map<string, Buffer>();

  constructor(private readonly selectFile?: (path: string, isDirectory: boolean) => boolean) {}

  accept(chunk: Buffer): void {
    if (this.buffered.length) {
      // Only a partial header can survive between chunks.
      const needed = 512 - this.buffered.length;
      this.buffered = Buffer.concat([this.buffered, chunk.subarray(0, needed)]);
      if (this.buffered.length < 512) return;
      this.header(this.buffered);
      chunk = chunk.subarray(needed);
    }
    this.buffered = chunk;
    while (this.buffered.length) {
      if (this.remaining) {
        this.consumeBody();
      } else if (this.padding) {
        const consumed = Math.min(this.padding, this.buffered.length);
        if (this.buffered.subarray(0, consumed).some((byte) => byte !== 0)) invalid('nonzero member padding');
        this.buffered = this.buffered.subarray(consumed);
        this.padding -= consumed;
      } else {
        if (this.buffered.length < 512) return;
        const header = this.buffered.subarray(0, 512);
        this.buffered = this.buffered.subarray(512);
        this.header(header);
      }
    }
  }

  private consumeBody(): void {
    const consumed = Math.min(this.remaining, this.buffered.length);
    if (this.metadataType) this.metadataParts.push(Buffer.from(this.buffered.subarray(0, consumed)));
    if (this.captured) this.buffered.copy(this.captured, this.captured.length - this.remaining, 0, consumed);
    this.buffered = this.buffered.subarray(consumed);
    this.remaining -= consumed;
    if (!this.remaining) this.captured = undefined;
    if (!this.remaining && this.metadataType) this.finishMetadata();
  }

  private finishMetadata(): void {
    const bytes = Buffer.concat(this.metadataParts);
    if (this.metadataType === 'L') {
      if (this.pendingLongPath || this.pendingPax) invalid('ambiguous stacked path extensions');
      this.pendingLongPath = field(bytes);
      pathBudget(this.pendingLongPath);
    } else {
      const values = parsePax(bytes, this.metadataType === 'g');
      if (this.metadataType === 'x') {
        if (this.pendingPax || this.pendingLongPath) invalid('ambiguous stacked PAX extensions');
        this.pendingPax = values;
      }
    }
    this.metadataParts = [];
    this.metadataType = '';
  }

  private header(bytes: Buffer): void {
    if (bytes.every((byte) => byte === 0)) {
      this.zeroBlocks += 1;
      return;
    }
    if (this.zeroBlocks) invalid('nonzero data after archive terminator');
    const { name, type, size } = readHeader(bytes);
    if (type === 'x' || type === 'g' || type === 'L') {
      this.beginMetadata(type, size);
      return;
    }
    this.beginMember(name, type, size);
  }

  private beginMetadata(type: string, size: number): void {
    if (!size || size > PLUGIN_ARCHIVE_BUDGET.metadataRecordBytes) {
      invalid('metadata budget exceeded');
    }
    this.metadataType = type;
    this.remaining = size;
    this.padding = (512 - (size % 512)) % 512;
  }

  private beginMember(name: string, type: string, size: number): void {
    if (type !== '0' && type !== '\0' && type !== '5') invalid('link or special member');
    const effectivePath = this.pendingLongPath ?? this.pendingPax?.get('path') ?? name;
    const effectiveSize = this.pendingPax?.has('size') ? Number(this.pendingPax.get('size')) : size;
    pathBudget(effectivePath);
    this.pendingLongPath = undefined;
    this.pendingPax = undefined;
    if (type === '5' && (size !== 0 || effectiveSize !== 0)) invalid('directory with payload');
    this.remaining = effectiveSize;
    this.padding = (512 - (effectiveSize % 512)) % 512;
    if (!this.selectFile) return;
    const path = posix.normalize(effectivePath.replace(/\/$/u, ''));
    // BSD tar may prepend AppleDouble metadata for the package root.
    if (path === '._package' && type !== '5') return;
    if (path !== 'package' && !path.startsWith('package/')) invalid('member outside the canonical package');
    if (!this.selectFile(path, type === '5')) return;
    if (type === '5' || this.files.has(path)) invalid('ambiguous static file');
    this.capturedBytes += effectiveSize;
    if (effectiveSize > 1024 * 1024 || this.capturedBytes > 8 * 1024 * 1024)
      invalid('static file byte budget exceeded');
    const bytes = Buffer.alloc(effectiveSize);
    this.files.set(path, bytes);
    if (effectiveSize) this.captured = bytes;
  }

  finish(): void {
    if (
      this.remaining ||
      this.padding ||
      this.buffered.length ||
      this.zeroBlocks < 2 ||
      this.pendingPax ||
      this.pendingLongPath
    ) {
      invalid('truncated archive or dangling extension');
    }
  }
}

/** Validate the whole archive and optionally collect selected inert files without extracting a tree. */
export async function preflightPluginArchive(
  archive: string | Readable,
  signal?: AbortSignal,
  selectFile?: (path: string, isDirectory: boolean) => boolean,
  inspectCompressed?: (chunk: Buffer) => void,
): Promise<ReadonlyMap<string, Buffer>> {
  const reader = new TarReader(selectFile);
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      try {
        reader.accept(chunk);
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
    final(callback) {
      try {
        reader.finish();
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
  });
  const deadline = AbortSignal.timeout(PLUGIN_ARCHIVE_BUDGET.deadlineMs);
  const source = typeof archive === 'string' ? createReadStream(archive) : archive;
  const inspect = inspectCompressed
    ? [
        new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            inspectCompressed(chunk);
            callback(null, chunk);
          },
        }),
      ]
    : [];
  await pipeline([source, ...inspect, createGunzip(), sink], {
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  return reader.files;
}

/** Hash and preflight the same compressed stream in the Console worker. */
export async function scanVerifiedConsoleArchive({
  archive,
  packageDigest,
}: {
  archive: string;
  packageDigest: string;
}) {
  const identity = await archiveIdentity(archive);
  const handle = await open(archive, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (archiveStatIdentity(await handle.stat({ bigint: true })) !== identity) invalid('archive changed before read');
    const hash = createHash('sha512');
    const directories = new Set<'components' | 'i18n'>();
    const members = await preflightPluginArchive(
      handle.createReadStream({ autoClose: false }),
      undefined,
      (path, isDirectory) => {
        if (path === 'package/plugin.yaml' || path === 'package/manifest.json') return true;
        if (!path.startsWith('package/console/')) return false;
        const name = path.slice('package/console/'.length);
        // AppleDouble sidecars are binary metadata with the original asset extension.
        if (!isDirectory && posix.basename(name).startsWith('._')) return false;
        const [directory] = name.split('/', 1);
        if ((isDirectory || name.includes('/')) && (directory === 'components' || directory === 'i18n'))
          directories.add(directory);
        return /^(pdl\.yaml|i18n\/[^/]+\.yaml|components\/[^/]+\.(js|css))$/u.test(name);
      },
      (chunk) => hash.update(chunk),
    );
    if (`sha512-${hash.digest('base64')}` !== packageDigest) invalid('archive bytes do not match the admitted digest');
    if (
      archiveStatIdentity(await handle.stat({ bigint: true })) !== identity ||
      (await archiveIdentity(archive)) !== identity
    )
      invalid('archive changed during read');
    return { identity, directories, members };
  } finally {
    await handle.close();
  }
}
