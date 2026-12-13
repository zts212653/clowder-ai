import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import { assertKnownFragments, findUnresolvedFragmentRefs, ownFragmentNames } from './fragments.js';
import { readZip, writeZip } from './zip.js';

export { InvalidThemePackageError } from './fragments.js';

export const themeId = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const themeSchema = z
  .object({
    id: z.string().regex(themeId),
    name: z.string().min(1),
    version: z.string().min(1),
    contractVersion: z.string().min(1),
    uses: z.array(z.string().min(1)).optional(),
    pdl: z.record(z.unknown()),
  })
  .passthrough();
type Theme = z.infer<typeof themeSchema>;
type ManifestCache = {
  mtimeMs: number;
  size: number;
  parsed?: Promise<Theme>;
  metadata?: Promise<ReturnType<typeof identity>>;
};

export const assetMimes: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

/** One loading rule, two places: built-in packages ship with the console, the owner's own live in the project. */
export interface ThemeRoots {
  builtin: string;
  custom: string;
  manifests: Map<string, ManifestCache>;
}
export function themeRoots(projectRoot: string, builtinRoot: string): ThemeRoots {
  return {
    builtin: builtinRoot,
    custom: join(projectRoot, '.cat-cafe', 'console-themes'),
    manifests: new Map(),
  };
}
/** The folder of package id: a built-in one wins (its id cannot be imported over). */
export async function packageDir(roots: ThemeRoots, id: string): Promise<string> {
  return (await packageIds(roots.builtin)).includes(id) ? join(roots.builtin, id) : join(roots.custom, id);
}
export async function isBuiltin(roots: ThemeRoots, id: string): Promise<boolean> {
  return (await packageIds(roots.builtin)).includes(id);
}

function validateTheme(value: unknown): Theme {
  const parsed = themeSchema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid theme identity or pdl');
  return parsed.data;
}

async function packageIds(root: string): Promise<string[]> {
  try {
    return (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && themeId.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function packageFileNames(root: string): Promise<string[]> {
  const names: string[] = [];
  async function visit(path: string): Promise<void> {
    for (const entry of await readdir(join(root, path), { withFileTypes: true })) {
      const name = path ? `${path}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await visit(name);
      else names.push(name);
    }
  }
  await visit('');
  return names;
}

async function packageFiles(root: string, names?: string[]): Promise<Record<string, Buffer>> {
  const files: Record<string, Buffer> = Object.create(null);
  for (const name of names ?? (await packageFileNames(root))) files[name] = await readFile(join(root, name));
  return files;
}

function componentFiles(names: string[], id: string): string[] {
  return names.filter((name) => name.startsWith(`components/${id}/`)).sort();
}

async function installedComponents(roots: ThemeRoots, ownId: string, uses: string[], files: Record<string, Buffer>) {
  const sources: Record<string, Record<string, Buffer>> = Object.create(null);
  const ownFiles = Object.keys(files);
  const missing = new Set(uses.filter((id) => !componentFiles(ownFiles, id).length));
  if (!missing.size) return sources;
  const dirs = [
    ...(await packageIds(roots.builtin)).map((id) => [id, join(roots.builtin, id)]),
    ...(await packageIds(roots.custom)).map((id) => [id, join(roots.custom, id)]),
  ];
  for (const [id, dir] of dirs) {
    if (!missing.size) break;
    if (id === ownId) continue;
    const installed = await packageFileNames(dir);
    for (const component of missing) {
      const contents = componentFiles(installed, component);
      if (!contents.length) continue;
      sources[component] = await packageFiles(dir, contents);
      missing.delete(component);
    }
  }
  if (missing.size) throw new Error('Missing used component package');
  return sources;
}

function allowedName(name: string): boolean {
  return (
    name === 'theme.yaml' ||
    /^components\/[^/]+\/[^/]+\.(js|css)$/.test(name) ||
    /^i18n\/[^/]+\/[^/]+\.json$/.test(name) ||
    /^assets\/[^/]+\.(png|jpg|jpeg|webp|gif|svg|woff2|woff|ttf)$/.test(name) ||
    /^licenses\/[^/]+\.txt$/.test(name) // the assets' licence texts (a font's OFL) ship with the package
  );
}
/** A folder compressed with Finder / Explorer puts everything under one top folder: the package is that folder. */
function packageLayout(raw: Record<string, Buffer>): Record<string, Buffer> {
  const names = Object.keys(raw);
  const top = raw['theme.yaml'] ? '' : names.find((name) => /^[^/]+\/theme\.yaml$/.test(name))?.split('/')[0];
  if (top === undefined) throw new Error('Missing theme.yaml');
  const files: Record<string, Buffer> = Object.create(null);
  for (const name of names) {
    if (top && !name.startsWith(`${top}/`)) throw new Error('Invalid zip path');
    const path = top ? name.slice(top.length + 1) : name;
    if (!allowedName(path)) throw new Error('Invalid zip path');
    files[path] = raw[name];
  }
  return files;
}

export async function installPackage(roots: ThemeRoots, zip: Buffer): Promise<{ id: string } | { custom: Theme }> {
  const files = packageLayout(readZip(zip));
  let value: unknown;
  try {
    value = parse(files['theme.yaml'].toString('utf8'));
  } catch {
    throw new Error('Invalid theme.yaml');
  }
  const theme = validateTheme(value);
  if ('doc' in theme.pdl) return { custom: theme };
  if (await isBuiltin(roots, theme.id)) throw new Error('Built-in theme id');
  for (const name of Object.keys(files).filter((name) => name.startsWith('i18n/'))) {
    try {
      if (!z.record(z.unknown()).safeParse(JSON.parse(files[name].toString('utf8'))).success) throw new Error();
    } catch {
      throw new Error('Invalid i18n JSON');
    }
  }
  const root = roots.custom;
  await installedComponents(roots, theme.id, theme.uses ?? [], files);
  await validateThemeFragments(roots, theme.id, theme.pdl);
  await mkdir(root, { recursive: true });
  const temporary = await mkdtemp(join(root, '.import-'));
  const target = join(root, theme.id);
  const previous = join(temporary, 'previous');
  const incoming = join(temporary, 'incoming');
  let moved = false;
  try {
    await mkdir(incoming);
    for (const [name, data] of Object.entries(files)) {
      await mkdir(dirname(join(incoming, name)), { recursive: true });
      await writeFile(join(incoming, name), data);
    }
    try {
      await rename(target, previous);
      moved = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      await rename(incoming, target);
    } catch (error) {
      if (moved) {
        await rename(previous, target);
        moved = false;
      }
      throw error;
    }
    moved = false;
  } finally {
    if (!moved) await rm(temporary, { recursive: true, force: true });
  }
  roots.manifests.delete(target);
  return { id: theme.id };
}

function identity(theme: Theme) {
  const { id, name, version, contractVersion } = theme;
  return { id, name, version, contractVersion };
}

/** Trusted worker entry point for the CPU-bound part of a theme read. */
export function parseThemeManifest(source: string): Theme {
  return parse(source);
}

async function manifestCache(roots: ThemeRoots, dir: string): Promise<ManifestCache> {
  const { mtimeMs, size } = await stat(join(dir, 'theme.yaml'));
  const cached = roots.manifests.get(dir);
  if (cached?.mtimeMs === mtimeMs && cached.size === size) return cached;

  const entry = { mtimeMs, size };
  roots.manifests.set(dir, entry);
  return entry;
}

const INLINE_MANIFEST_LIMIT_BYTES = 16 * 1024;

function readManifest(dir: string, cache: ManifestCache, builtin: boolean, source?: string): Promise<Theme> {
  if (cache.parsed) return cache.parsed;
  const parsed = (source === undefined ? readFile(join(dir, 'theme.yaml'), 'utf8') : Promise.resolve(source)).then(
    async (text) => {
      // Starting a worker costs more than parsing a small manifest once per file version.
      if (cache.size < INLINE_MANIFEST_LIMIT_BYTES && Buffer.byteLength(text, 'utf8') < INLINE_MANIFEST_LIMIT_BYTES) {
        return parseThemeManifest(text);
      }
      const { runModuleWorker } = await import('../../utils/run-module-worker.js');
      return runModuleWorker<Theme>({
        moduleUrl: new URL(import.meta.url),
        exportName: 'parseThemeManifest',
        input: text,
      }).catch((error: NodeJS.ErrnoException) => {
        // Preserve the import limit for manifests that outgrow the shared worker heap.
        if (!builtin && error.code === 'ERR_WORKER_OUT_OF_MEMORY') return parseThemeManifest(text);
        throw error;
      });
    },
  );
  cache.parsed = parsed;
  void parsed.catch(() => {
    delete cache.parsed;
  });
  return parsed;
}

const identitySchema = themeSchema.pick({ id: true, name: true, version: true, contractVersion: true }).strip();

async function readIdentity(roots: ThemeRoots, dir: string, builtin: boolean) {
  const cache = await manifestCache(roots, dir);
  if (cache.metadata) return cache.metadata;
  // Identity normally precedes pdl; leave the full document to the package reader.
  const metadata = open(join(dir, 'theme.yaml'), 'r').then(async (file) => {
    const { buffer, bytesRead } = await file
      .read({ buffer: Buffer.alloc(Math.min(cache.size, 64 * 1024)) })
      .finally(() => file.close());
    const source = buffer.toString('utf8', 0, bytesRead);
    const pdl = source.search(/^(?:pdl|'pdl'|"pdl")[ \t]*:/m);
    if (pdl > 0) {
      try {
        const header = identitySchema.safeParse(parse(source.slice(0, pdl)));
        if (header.success) return header.data;
      } catch {
        // A split inside YAML syntax needs the full manifest parser.
      }
    }
    return readManifest(dir, cache, builtin, bytesRead === cache.size ? source : undefined).then(identity);
  });
  cache.metadata = metadata;
  void metadata.catch(() => {
    delete cache.metadata;
  });
  return metadata;
}

type ListedPackage = Awaited<ReturnType<typeof readIdentity>> & { builtin?: true };

/** One unreadable folder must not take the whole catalog down: warn and keep the healthy packages. */
async function listedPackage(roots: ThemeRoots, dir: string, builtin: boolean): Promise<ListedPackage | null> {
  try {
    const packageIdentity = await readIdentity(roots, dir, builtin);
    return builtin ? { ...packageIdentity, builtin: true } : packageIdentity;
  } catch (error) {
    console.warn(`[console-themes] skipping unreadable package ${dir}: ${(error as Error).message}`);
    return null;
  }
}

export async function listPackages(roots: ThemeRoots) {
  const [builtin, custom] = await Promise.all([packageIds(roots.builtin), packageIds(roots.custom)]);
  const packages = await Promise.all([
    ...builtin.map((id) => listedPackage(roots, join(roots.builtin, id), true)),
    ...custom.filter((id) => !builtin.includes(id)).map((id) => listedPackage(roots, join(roots.custom, id), false)),
  ]);
  return packages.filter((entry): entry is ListedPackage => entry !== null);
}

async function validateThemeFragments(roots: ThemeRoots, id: string, pdl: Record<string, unknown>): Promise<void> {
  if (!findUnresolvedFragmentRefs(pdl).length) return;
  let baseFrags: Set<string> | undefined;
  if (id !== 'default') {
    const dir = await packageDir(roots, 'default');
    try {
      const cache = await manifestCache(roots, dir);
      const base = await readManifest(dir, cache, dir === join(roots.builtin, 'default'));
      baseFrags = ownFragmentNames(base.pdl);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  assertKnownFragments(id, pdl, baseFrags);
}

export async function readPackage(roots: ThemeRoots, id: string) {
  const dir = await packageDir(roots, id);
  const builtin = dir === join(roots.builtin, id);
  const [names, theme] = await Promise.all([
    packageFileNames(dir),
    manifestCache(roots, dir).then((cache) => readManifest(dir, cache, builtin)),
  ]);
  await validateThemeFragments(roots, id, theme.pdl);
  const uses = theme.uses ?? [];
  const contents = new Set([
    ...names.filter((name) => name.startsWith('i18n/')),
    ...uses.flatMap((component) => componentFiles(names, component)),
  ]);
  const files = await packageFiles(dir, [...contents]);
  const sources = await installedComponents(roots, id, uses, files);
  const components: Record<string, { js: string[]; css: string[] }> = Object.create(null);
  for (const component of uses) {
    const source = sources[component] ?? files;
    components[component] = { js: [], css: [] };
    for (const name of componentFiles(Object.keys(source), component)) {
      components[component][extname(name) === '.js' ? 'js' : 'css'].push(source[name].toString('utf8'));
    }
  }
  const i18n: Record<string, Record<string, unknown>> = Object.create(null);
  // theme.yaml may describe an asset (a font's family / weight, its licence): the description travels with it
  const meta = (theme.assets ?? {}) as Record<string, Record<string, unknown>>;
  const assets: Record<string, Record<string, unknown> & { type: 'image' | 'font'; mime: string; src: string }> =
    Object.create(null);
  // Asset names supply metadata here. The asset route reads the bytes on demand.
  for (const name of names.sort()) {
    if (name.startsWith('i18n/')) {
      const lang = name.split('/')[1];
      i18n[lang] = { ...i18n[lang], ...JSON.parse(files[name].toString('utf8')) };
    } else if (name.startsWith('assets/')) {
      const file = name.slice('assets/'.length);
      const extension = extname(file);
      const mime = assetMimes[extension];
      const key = file.slice(0, -extension.length);
      assets[key] = {
        ...meta[key],
        type: mime.startsWith('font/') ? 'font' : 'image',
        mime,
        src: `/api/console-themes/packages/${id}/assets/${encodeURIComponent(file)}`,
      };
    }
  }
  return {
    ...identity(theme),
    ...(builtin ? { builtin: true } : {}),
    uses,
    pdl: theme.pdl,
    components,
    i18n,
    assets,
  };
}

export async function exportPackage(roots: ThemeRoots, id: string): Promise<Buffer> {
  return writeZip(await packageFiles(await packageDir(roots, id)));
}

export function exportCustomTheme(value: unknown): { id: string; zip: Buffer } {
  const theme = validateTheme(value);
  if (!('doc' in theme.pdl)) throw new Error('Expected a custom theme');
  return { id: theme.id, zip: writeZip({ 'theme.yaml': Buffer.from(stringify(theme)) }) };
}
