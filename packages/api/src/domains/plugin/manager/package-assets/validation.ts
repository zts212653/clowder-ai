import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { type PluginIconSpec, type PluginPdlFragment, pluginPdlSchema } from '@cat-cafe/shared';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { parse as parseYaml } from 'yaml';
import type {
  VerifiedPluginConsoleFiles,
  VerifiedPluginPackage,
  VerifiedPluginStaticFile,
} from '../../external-runtime/types.js';
import type { PluginPackageRecord } from '../../host-inventory/types.js';
import { type PluginManagerPackageAsset, PluginManagerPackageAssetError } from './contract.js';

const MAX_PLUGIN_ICON_BYTES = 1024 * 1024;
const MAX_PLUGIN_README_BYTES = 256 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IHDR = Buffer.from('IHDR');

interface PackageIdentity {
  readonly pluginId: string;
  readonly version: string;
  readonly icon?: Exclude<PluginIconSpec, string>;
}

export function objectIcon(value: unknown): Exclude<PluginIconSpec, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as { type?: unknown; src?: unknown };
  if (
    (candidate.type !== 'svg' && candidate.type !== 'png') ||
    typeof candidate.src !== 'string' ||
    candidate.src.length === 0
  ) {
    return undefined;
  }
  return { type: candidate.type, src: candidate.src };
}

function packageIdentity(manifest: unknown): PackageIdentity | undefined {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return undefined;
  const candidate = manifest as { pluginId?: unknown; version?: unknown; icon?: unknown };
  if (typeof candidate.pluginId !== 'string' || typeof candidate.version !== 'string') return undefined;
  const icon = objectIcon(candidate.icon);
  return {
    pluginId: candidate.pluginId,
    version: candidate.version,
    ...(icon === undefined ? {} : { icon }),
  };
}

function pathInside(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function assertPng(bytes: Buffer): void {
  if (
    bytes.byteLength < 24 ||
    !bytes.subarray(0, PNG_SIGNATURE.byteLength).equals(PNG_SIGNATURE) ||
    bytes.readUInt32BE(8) !== 13 ||
    !bytes.subarray(12, 16).equals(PNG_IHDR)
  ) {
    throw new PluginManagerPackageAssetError('INVALID_ASSET', 'declared PNG icon has invalid media bytes');
  }
}

function assertSvg(bytes: Buffer): void {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '');
  } catch (error) {
    throw new PluginManagerPackageAssetError('INVALID_ASSET', 'declared SVG icon is not UTF-8 XML', { cause: error });
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(text) || XMLValidator.validate(text) !== true) {
    throw new PluginManagerPackageAssetError('INVALID_ASSET', 'declared SVG icon is not safe XML');
  }
  try {
    const parsed = new XMLParser({ ignoreAttributes: false, processEntities: false, removeNSPrefix: true }).parse(
      text,
    ) as Record<string, unknown>;
    if (!Object.hasOwn(parsed, 'svg')) {
      throw new PluginManagerPackageAssetError('INVALID_ASSET', 'declared SVG icon has no SVG document root');
    }
  } catch (error) {
    if (error instanceof PluginManagerPackageAssetError) throw error;
    throw new PluginManagerPackageAssetError('INVALID_ASSET', 'declared SVG icon could not be parsed', {
      cause: error,
    });
  }
}

export async function readVerifiedIcon(
  located: VerifiedPluginPackage,
  expected: PackageIdentity,
): Promise<PluginManagerPackageAsset> {
  const icon = verifiedPackageIcon(located.manifest, expected);
  await located.verifyIntegrity();
  const bytes = await readBoundedStableFile(
    await resolveDeclaredIconPath(located.rootDir, icon.src),
    MAX_PLUGIN_ICON_BYTES,
  );
  await located.verifyIntegrity();

  return pluginIconAsset(icon.type, bytes);
}

export function pluginIconAsset(type: 'png' | 'svg', bytes: Buffer): PluginManagerPackageAsset {
  if (bytes.length > MAX_PLUGIN_ICON_BYTES)
    throw new PluginManagerPackageAssetError('INVALID_ASSET', 'plugin icon exceeds size limit');
  if (type === 'png') assertPng(bytes);
  else assertSvg(bytes);
  return {
    bytes,
    contentType: type === 'png' ? 'image/png' : 'image/svg+xml',
    etag: `"${createHash('sha256').update(bytes).digest('hex')}"`,
  };
}

export function verifiedPackageIcon(manifest: unknown, expected: PackageIdentity): Exclude<PluginIconSpec, string> {
  const identity = packageIdentity(manifest);
  if (!identity || identity.pluginId !== expected.pluginId || identity.version !== expected.version) {
    throw new PluginManagerPackageAssetError('INVALID_ASSET', 'package icon identity does not match Host truth');
  }
  if (!identity.icon) {
    throw new PluginManagerPackageAssetError('ASSET_NOT_FOUND', 'plugin does not declare a package icon');
  }
  if (expected.icon && JSON.stringify(identity.icon) !== JSON.stringify(expected.icon)) {
    throw new PluginManagerPackageAssetError('INVALID_ASSET', 'package icon declaration does not match Host truth');
  }
  return identity.icon;
}

async function resolveDeclaredIconPath(rootDir: string, source: string): Promise<string> {
  try {
    const root = await realpath(rootDir);
    const declaredPath = resolve(root, source);
    if (!pathInside(root, declaredPath)) {
      throw new PluginManagerPackageAssetError('INVALID_ASSET', 'declared plugin icon escapes the package root');
    }
    const iconPath = await realpath(declaredPath);
    if (!pathInside(root, iconPath)) {
      throw new PluginManagerPackageAssetError('INVALID_ASSET', 'declared plugin icon escapes the package root');
    }
    return iconPath;
  } catch (error) {
    if (error instanceof PluginManagerPackageAssetError) throw error;
    throw new PluginManagerPackageAssetError('ASSET_NOT_FOUND', 'declared plugin icon is unavailable', {
      cause: error,
    });
  }
}

async function readBoundedStableFile(filePath: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)).catch((error) => {
    throw new PluginManagerPackageAssetError('ASSET_NOT_FOUND', 'plugin package file is unavailable', {
      cause: error,
    });
  });
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size === 0 || before.size > maxBytes) {
      throw new PluginManagerPackageAssetError('INVALID_ASSET', 'plugin package file is not a bounded regular file');
    }
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs
    ) {
      throw new PluginManagerPackageAssetError('INVALID_ASSET', 'plugin package file changed while being read');
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

function packageIdentityMatches(manifest: unknown, expected: PackageIdentity): boolean {
  const identity = packageIdentity(manifest);
  return identity?.pluginId === expected.pluginId && identity.version === expected.version;
}

async function resolvePackageReadmePath(rootDir: string): Promise<string | undefined> {
  const root = await realpath(rootDir);
  const declaredPath = resolve(root, 'README.md');
  try {
    const readmePath = await realpath(declaredPath);
    if (!pathInside(root, readmePath)) {
      throw new PluginManagerPackageAssetError('INVALID_ASSET', 'plugin README escapes the package root');
    }
    return readmePath;
  } catch (error) {
    if (error instanceof PluginManagerPackageAssetError) throw error;
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined;
    throw new PluginManagerPackageAssetError('INVALID_ASSET', 'plugin README could not be resolved', {
      cause: error,
    });
  }
}

export async function readVerifiedReadme(
  located: VerifiedPluginPackage,
  expected: PackageIdentity,
): Promise<string | undefined> {
  if (!packageIdentityMatches(located.manifest, expected)) {
    throw new PluginManagerPackageAssetError('INVALID_ASSET', 'package README identity does not match Host truth');
  }
  await located.verifyIntegrity();
  const readmePath = await resolvePackageReadmePath(located.rootDir);
  if (readmePath === undefined) return undefined;
  const bytes = await readBoundedStableFile(readmePath, MAX_PLUGIN_README_BYTES);
  await located.verifyIntegrity();
  return decodePackageReadme(bytes);
}

export function readStaticPackageReadme(file: VerifiedPluginStaticFile, expected: PackageIdentity): string | undefined {
  if (!packageIdentityMatches(file.manifest, expected)) {
    throw new PluginManagerPackageAssetError('INVALID_ASSET', 'package README identity does not match Host truth');
  }
  return file.bytes === undefined ? undefined : decodePackageReadme(file.bytes);
}

function decodePackageReadme(bytes: Uint8Array): string {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_PLUGIN_README_BYTES) {
    throw new PluginManagerPackageAssetError('INVALID_ASSET', 'plugin README is empty or exceeds its size limit');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new PluginManagerPackageAssetError('INVALID_ASSET', 'plugin README is not valid UTF-8');
  }
}

const MAX_PLUGIN_CONSOLE_BYTES = 512 * 1024;
type ConsoleProjection = { pdl?: PluginPdlFragment } & Pick<PluginPdlFragment, 'components' | 'i18n'>;

function parseConsolePdl(text: string): PluginPdlFragment {
  const parsed = pluginPdlSchema.safeParse(parseYaml(text));
  if (!parsed.success) throw new PluginManagerPackageAssetError('INVALID_ASSET', 'console pdl.yaml is invalid');
  return parsed.data;
}

export function readStaticPackageConsole(
  { manifest, files, directories }: VerifiedPluginConsoleFiles,
  expected: PackageIdentity,
): ConsoleProjection {
  if (!packageIdentityMatches(manifest, expected)) {
    throw new PluginManagerPackageAssetError('INVALID_ASSET', 'package console identity does not match Host truth');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const text = (bytes: Buffer) => {
    if (bytes.length === 0 || bytes.length > MAX_PLUGIN_CONSOLE_BYTES) {
      throw new PluginManagerPackageAssetError('INVALID_ASSET', 'console file is empty or exceeds its size limit');
    }
    return decoder.decode(bytes);
  };
  const pdl = files.get('pdl.yaml');
  const out: ConsoleProjection = pdl ? { pdl: parseConsolePdl(text(pdl)) } : {};
  const components = [...files].filter(([name]) => name.startsWith('components/')).sort(([a], [b]) => (a < b ? -1 : 1));
  if (directories.has('components')) {
    const of = (ext: string) => components.filter(([name]) => name.endsWith(ext)).map(([, bytes]) => text(bytes));
    out.components = { js: of('.js'), css: of('.css') };
  }
  const i18n = [...files].filter(([name]) => name.startsWith('i18n/'));
  if (directories.has('i18n'))
    out.i18n = Object.fromEntries(i18n.map(([name, bytes]) => [name.slice(5, -5), parseYaml(text(bytes))]));
  return out;
}

/** A package's console: console/pdl.yaml, console/i18n/<language>.yaml and optional console/components (js, css). */
export async function readVerifiedConsole(
  located: VerifiedPluginPackage,
  expected: PackageIdentity,
  onStage?: (name: 'verify' | 'read') => void,
): Promise<ConsoleProjection> {
  if (!packageIdentityMatches(located.manifest, expected)) {
    throw new PluginManagerPackageAssetError('INVALID_ASSET', 'package console identity does not match Host truth');
  }
  onStage?.('verify');
  await located.verifyIntegrity();
  onStage?.('read');
  const dir = resolve(located.rootDir, 'console');
  const text = async (file: string) => {
    const full = resolve(dir, file);
    if (!pathInside(located.rootDir, full))
      throw new PluginManagerPackageAssetError('INVALID_ASSET', 'console path escapes');
    return new TextDecoder('utf-8', { fatal: true }).decode(
      await readBoundedStableFile(full, MAX_PLUGIN_CONSOLE_BYTES),
    );
  };
  const names = await readdir(dir).catch(() => [] as string[]);
  const out: ConsoleProjection = {};
  // The console is the host's: console/pdl.yaml, never the manifest the plugin's own runtime validates.
  if (names.includes('pdl.yaml')) {
    out.pdl = parseConsolePdl(await text('pdl.yaml'));
  }
  if (names.includes('components')) {
    const files = (await readdir(resolve(dir, 'components'))).sort();
    const of = (ext: string) =>
      Promise.all(files.filter((name) => name.endsWith(ext)).map((name) => text('components/' + name)));
    out.components = { js: await of('.js'), css: await of('.css') };
  }
  if (names.includes('i18n')) {
    const files = (await readdir(resolve(dir, 'i18n'))).filter((name) => name.endsWith('.yaml'));
    out.i18n = Object.fromEntries(
      await Promise.all(files.map(async (name) => [name.slice(0, -5), parseYaml(await text('i18n/' + name))])),
    );
  }
  onStage?.('verify');
  await located.verifyIntegrity();
  return out;
}

export function inventoryIdentity(record: PluginPackageRecord): PackageIdentity {
  const identity = packageIdentity(record.manifest);
  if (!identity) {
    throw new PluginManagerPackageAssetError('INVALID_ASSET', 'installed package metadata is invalid');
  }
  return identity;
}
