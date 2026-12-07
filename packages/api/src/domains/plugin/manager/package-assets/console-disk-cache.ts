import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { archiveIdentity } from '../../external-runtime/archive-preflight.js';
import { packageDirectoryName } from '../../external-runtime/filesystem-package-locator.js';
import type { readStaticPackageConsole } from './validation.js';

type ConsoleFiles = ReturnType<typeof readStaticPackageConsole>;
type Receipt = {
  packageDigest: string;
  archiveIdentity: string;
  hasConsole: boolean;
  consoleDigest: string;
};
const CACHE_NAME = 'console-cache.v1.json';
const HEADER_BYTES = 1024;
const CACHE_BYTES = 16 * 1024 * 1024;

export class PackageConsoleDiskCache {
  private key: Buffer | undefined;
  private keyWrite: Promise<Buffer | undefined> | undefined;

  constructor(private readonly packagesRoot: string) {}

  private packagePath(digest: string, name: string): string {
    return join(this.packagesRoot, packageDirectoryName(digest), name);
  }

  private get keyPath(): string {
    return join(this.packagesRoot, '.console-cache.v1.key');
  }

  private async readKey(): Promise<Buffer | undefined> {
    if (this.key) return this.key;
    const stat = await lstat(this.keyPath);
    if (!stat.isFile() || stat.size !== 32 || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0))
      return undefined;
    const bytes = await readFile(this.keyPath, { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
    if (bytes.byteLength === 32) this.key = bytes;
    return this.key;
  }

  private async loadWriteKey(): Promise<Buffer | undefined> {
    const existing = await this.readKey().catch(() => undefined);
    if (existing) return existing;
    const bytes = randomBytes(32);
    return writeFile(this.keyPath, bytes, { mode: 0o600, flag: 'wx' }).then(
      () => (this.key = bytes),
      () => this.readKey(),
    );
  }

  private signature(key: Buffer, receipt: string) {
    return createHmac('sha256', key).update(CACHE_NAME).update(receipt).digest();
  }

  private async verifiedReceipt(header: string): Promise<Receipt | undefined> {
    const { signature, ...receipt } = JSON.parse(header) as Receipt & { signature?: unknown };
    if (typeof signature !== 'string') return undefined;
    const key = await this.readKey();
    if (!key) return undefined;
    const actual = Buffer.from(signature, 'base64url');
    const expected = this.signature(key, JSON.stringify(receipt));
    if (actual.byteLength !== expected.byteLength || !timingSafeEqual(actual, expected)) return undefined;
    return receipt;
  }

  async read(digest: string, presenceOnly = false): Promise<{ receipt: Receipt; files?: ConsoleFiles } | undefined> {
    const file = await open(
      this.packagePath(digest, CACHE_NAME),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    ).catch(() => undefined);
    if (!file) return undefined;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > CACHE_BYTES) return undefined;
      const prefix = Buffer.alloc(HEADER_BYTES);
      const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
      const newline = prefix.subarray(0, bytesRead).indexOf(10);
      if (newline < 2 || prefix[newline - 1] !== 44) return undefined;
      // The first line contains the authenticated receipt so inventory reads skip the files.
      const receipt = await this.verifiedReceipt(`${prefix.toString('utf8', 0, newline - 1)}}`);
      const archive = this.packagePath(digest, 'package.tgz');
      if (!receipt || receipt.packageDigest !== digest || receipt.archiveIdentity !== (await archiveIdentity(archive)))
        return undefined;
      if (presenceOnly) return { receipt };
      const body = Buffer.alloc(stat.size - newline - 1);
      if ((await file.read(body, 0, body.length, newline + 1)).bytesRead !== body.length) return undefined;
      const { console: files } = JSON.parse(`{${body.toString()}`) as { console: ConsoleFiles };
      const hash = createHash('sha256').update(JSON.stringify(files)).digest('hex');
      if (hash !== receipt.consoleDigest || receipt.archiveIdentity !== (await archiveIdentity(archive)))
        return undefined;
      return { receipt, files };
    } catch {
      return undefined;
    } finally {
      await file.close();
    }
  }

  async write(digest: string, identity: string, files: ConsoleFiles): Promise<void> {
    if (identity !== (await archiveIdentity(this.packagePath(digest, 'package.tgz')))) return;
    const projection = JSON.stringify(files);
    const receipt = {
      packageDigest: digest,
      archiveIdentity: identity,
      hasConsole: files.pdl !== undefined,
      consoleDigest: createHash('sha256').update(projection).digest('hex'),
    } satisfies Receipt;
    this.keyWrite ??= this.loadWriteKey().catch(() => undefined);
    const key = await this.keyWrite;
    if (!key) {
      this.keyWrite = undefined;
      return;
    }
    const header = JSON.stringify({
      ...receipt,
      signature: this.signature(key, JSON.stringify(receipt)).toString('base64url'),
    });
    const source = `${header.slice(0, -1)},\n"console":${projection}}\n`;
    if (Buffer.byteLength(source) > CACHE_BYTES) return;

    // Only the Host writes the authenticated derivative. Publish the entire file together.
    const target = this.packagePath(digest, CACHE_NAME);
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, source, { flag: 'wx', mode: 0o600 });
      await rename(temporary, target);
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }
}
