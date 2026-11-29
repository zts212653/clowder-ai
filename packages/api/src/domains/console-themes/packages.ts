import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import { InvalidThemePackageError, ThemePackageInUseError, ThemePackageNotFoundError } from './errors.js';
import { readZip, writeZip } from './zip.js';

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
  builtinManifests: Map<string, { source: string; parsed: Promise<Theme> }>;
}
export function themeRoots(projectRoot: string, builtinRoot: string): ThemeRoots {
  return {
    builtin: builtinRoot,
    custom: join(projectRoot, '.cat-cafe', 'console-themes'),
    builtinManifests: new Map(),
  };
}
/** The folder of package id: a built-in one wins (its id cannot be imported over). */
export async function packageDir(roots: ThemeRoots, id: string): Promise<string> {
  return (await isBuiltin(roots, id)) ? join(roots.builtin, id) : join(roots.custom, id);
}
async function isBuiltin(roots: ThemeRoots, id: string): Promise<boolean> {
  return (await packageIds(roots.builtin, false)).includes(id);
}

function validateTheme(value: unknown): Theme {
  const parsed = themeSchema.safeParse(value);
  if (!parsed.success) throw new InvalidThemePackageError('Invalid theme identity or pdl');
  return parsed.data;
}

function parseThemeYaml(source: string): Theme {
  let parsed: unknown;
  try {
    parsed = parse(source);
  } catch {
    throw new InvalidThemePackageError('Invalid theme.yaml');
  }
  return validateTheme(parsed);
}

type ThemeManifestResult = { theme: Theme } | { invalid: string };

/** Trusted worker entry point. Pass invalid manifests as data so the caller can restore the domain error. */
export function parseThemeManifest(source: string): ThemeManifestResult {
  try {
    return { theme: parseThemeYaml(source) };
  } catch (error) {
    if (error instanceof InvalidThemePackageError) return { invalid: error.message };
    throw error;
  }
}

async function readManifest(roots: ThemeRoots, id: string, directory: string, manifest: Buffer): Promise<Theme> {
  const source = manifest.toString('utf8');
  // Imported themes retain their existing supported sizes and parsing path.
  if (directory !== join(roots.builtin, id)) return parseThemeYaml(source);

  const cache = roots.builtinManifests;
  const cached = cache.get(id);
  if (cached?.source === source) return cached.parsed;

  const parsed = import('../../utils/run-module-worker.js')
    .then(({ runModuleWorker }) =>
      runModuleWorker<ThemeManifestResult>({
        moduleUrl: new URL(import.meta.url),
        exportName: 'parseThemeManifest',
        input: source,
      }),
    )
    .then((result) => {
      if ('invalid' in result) throw new InvalidThemePackageError(result.invalid);
      return result.theme;
    });
  const entry = { source, parsed };
  cache.set(id, entry);
  void parsed.catch(() => {
    if (cache.get(id) === entry) cache.delete(id);
  });
  return parsed;
}

async function directoryEntries(directory: string, optional: boolean) {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    // Preserve the distinction between unavailable catalogue storage and a missing asset.
    throw new Error('Cannot list theme package directory', { cause: error });
  }
}

async function packageIds(directory: string, optional: boolean): Promise<string[]> {
  return (await directoryEntries(directory, optional))
    .filter((entry) => entry.isDirectory() && themeId.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

async function packageLocations(roots: ThemeRoots) {
  const builtin = await packageIds(roots.builtin, false);
  const custom = await packageIds(roots.custom, true);
  return [
    ...builtin.map((id) => ({ id, directory: join(roots.builtin, id), builtin: true })),
    ...custom
      .filter((id) => !builtin.includes(id))
      .map((id) => ({ id, directory: join(roots.custom, id), builtin: false })),
  ];
}
type PackageLocation = Awaited<ReturnType<typeof packageLocations>>[number];

async function listedTheme(location: PackageLocation, roots?: ThemeRoots): Promise<Theme | undefined> {
  try {
    const manifest = await readFile(join(location.directory, 'theme.yaml'));
    // Component dependency checks during writes keep their existing parsing path.
    const theme = roots
      ? await readManifest(roots, location.id, location.directory, manifest)
      : parseThemeYaml(manifest.toString('utf8'));
    return theme.id === location.id ? theme : undefined;
  } catch (error) {
    if (error instanceof InvalidThemePackageError || (error as NodeJS.ErrnoException).code === 'ENOENT')
      return undefined;
    throw error;
  }
}

async function packageFiles(root: string): Promise<Record<string, Buffer>> {
  const files: Record<string, Buffer> = Object.create(null);
  async function read(path: string): Promise<void> {
    for (const entry of await readdir(join(root, path), { withFileTypes: true })) {
      const name = path ? `${path}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await read(name);
      else files[name] = await readFile(join(root, name));
    }
  }
  await read('');
  return files;
}

function componentFiles(files: Record<string, Buffer>, id: string): string[] {
  return Object.keys(files)
    .filter((name) => name.startsWith(`components/${id}/`))
    .sort();
}

async function installedComponents(roots: ThemeRoots, ownId: string, uses: string[], files: Record<string, Buffer>) {
  const sources: Record<string, Record<string, Buffer>> = Object.create(null);
  const missing = new Set(uses.filter((id) => !componentFiles(files, id).length));
  for (const { id, directory } of await packageLocations(roots)) {
    if (!missing.size) break;
    if (id === ownId) continue;
    const installed = await packageFiles(directory);
    for (const component of missing) {
      if (componentFiles(installed, component).length) {
        sources[component] = installed;
        missing.delete(component);
      }
    }
  }
  if (missing.size) throw new InvalidThemePackageError('Missing used component package');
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
  if (top === undefined) throw new InvalidThemePackageError('Missing theme.yaml');
  const files: Record<string, Buffer> = Object.create(null);
  for (const name of names) {
    if (top && !name.startsWith(`${top}/`)) throw new InvalidThemePackageError('Invalid zip path');
    const path = top ? name.slice(top.length + 1) : name;
    if (!allowedName(path)) throw new InvalidThemePackageError('Invalid zip path');
    files[path] = raw[name];
  }
  return files;
}

/** Inspect component names without reading the assets or code of unrelated packages. */
async function componentNames(directory: string): Promise<Set<string>> {
  const root = join(directory, 'components');
  const names = new Set<string>();
  for (const entry of await directoryEntries(root, true)) {
    if (!entry.isDirectory()) continue;
    const files = await directoryEntries(join(root, entry.name), false);
    if (files.some((file) => file.isFile())) names.add(entry.name);
  }
  return names;
}

async function requireComponentsAfterChange(
  locations: PackageLocation[],
  current: PackageLocation,
  replacement: Record<string, Buffer>,
): Promise<void> {
  const missing = await componentNames(current.directory);
  for (const name of missing) {
    if (componentFiles(replacement, name).length) missing.delete(name);
  }
  if (missing.size === 0) return;

  // A component stays available if any unaffected package still provides it.
  const others = locations.filter(({ id }) => id !== current.id);
  for (const { directory } of others) {
    for (const name of await componentNames(directory)) missing.delete(name);
    if (missing.size === 0) return;
  }
  for (const other of others) {
    const theme = await listedTheme(other);
    if (theme?.uses?.some((name) => missing.has(name))) {
      throw new ThemePackageInUseError('Theme components are used by ' + other.id);
    }
  }
}

export async function installPackage(roots: ThemeRoots, zip: Buffer): Promise<{ id: string } | { custom: Theme }> {
  const files = packageLayout(readZip(zip));
  const theme = parseThemeYaml(files['theme.yaml'].toString('utf8'));
  if ('doc' in theme.pdl) return { custom: theme };
  const locations = await packageLocations(roots);
  const existing = locations.find(({ id }) => id === theme.id);
  if (existing?.builtin) throw new InvalidThemePackageError('Built-in theme id');
  for (const name of Object.keys(files).filter((name) => name.startsWith('i18n/'))) {
    try {
      if (!z.record(z.unknown()).safeParse(JSON.parse(files[name].toString('utf8'))).success) throw new Error();
    } catch {
      throw new InvalidThemePackageError('Invalid i18n JSON');
    }
  }
  const root = roots.custom;
  await installedComponents(roots, theme.id, theme.uses ?? [], files);
  if (existing) await requireComponentsAfterChange(locations, existing, files);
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
  return { id: theme.id };
}

function identity(theme: Theme) {
  const { id, name, version, contractVersion } = theme;
  return { id, name, version, contractVersion };
}

export async function listPackages(roots: ThemeRoots) {
  const locations = await packageLocations(roots);
  const packages = [];
  for (const location of locations) {
    const theme = await listedTheme(location, roots);
    if (theme) packages.push({ ...identity(theme), ...(location.builtin ? { builtin: true } : {}) });
  }
  return packages;
}

export async function deletePackage(roots: ThemeRoots, id: string): Promise<void> {
  const locations = await packageLocations(roots);
  const target = locations.find((location) => location.id === id);
  if (!target) throw new ThemePackageNotFoundError('Theme or asset not found');
  if (target.builtin) throw new InvalidThemePackageError('Built-in theme');
  await requireComponentsAfterChange(locations, target, {});

  // Detach the package before recursive cleanup so readers never see a half-removed theme.
  const temporary = await mkdtemp(join(roots.custom, '.remove-'));
  try {
    await rename(target.directory, join(temporary, 'removed'));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function readPackage(roots: ThemeRoots, id: string) {
  const directory = await packageDir(roots, id);
  const files = await packageFiles(directory);
  const manifest = files['theme.yaml'];
  if (!manifest) throw new ThemePackageNotFoundError('Theme or asset not found');
  const theme = await readManifest(roots, id, directory, manifest);
  const uses = theme.uses ?? [];
  const sources = await installedComponents(roots, id, uses, files);
  const components: Record<string, { js: string[]; css: string[] }> = Object.create(null);
  for (const component of uses) {
    const source = sources[component] ?? files;
    components[component] = { js: [], css: [] };
    for (const name of componentFiles(source, component)) {
      components[component][extname(name) === '.js' ? 'js' : 'css'].push(source[name].toString('utf8'));
    }
  }
  const i18n: Record<string, Record<string, unknown>> = Object.create(null);
  // theme.yaml may describe an asset (a font's family / weight, its licence): the description travels with it
  const meta = (theme.assets ?? {}) as Record<string, Record<string, unknown>>;
  const assets: Record<string, Record<string, unknown> & { type: 'image' | 'font'; mime: string; src: string }> =
    Object.create(null);
  for (const name of Object.keys(files).sort()) {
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
  return { ...identity(theme), uses, pdl: theme.pdl, components, i18n, assets };
}

export async function exportPackage(roots: ThemeRoots, id: string): Promise<Buffer> {
  return writeZip(await packageFiles(await packageDir(roots, id)));
}

export function exportCustomTheme(value: unknown): { id: string; zip: Buffer } {
  const theme = validateTheme(value);
  if (!('doc' in theme.pdl)) throw new InvalidThemePackageError('Expected a custom theme');
  return { id: theme.id, zip: writeZip({ 'theme.yaml': Buffer.from(stringify(theme)) }) };
}
