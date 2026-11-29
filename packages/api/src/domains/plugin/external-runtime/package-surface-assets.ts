import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { DesktopWindowContribution } from '@clowder-ai/plugin-contract';
import type { StaticContentProviderContribution } from '../content-editor-runtime/admission.js';
import { readBoundedPackageFile } from './bounded-package-file.js';
import type { VerifiedPluginPackage } from './types.js';

/** The verified manifest's living body page; the Host's structural contribution type predates it. */
export function livingBodyEntry(
  contribution: StaticContentProviderContribution | DesktopWindowContribution,
): { readonly entrypoint: string; readonly integrity: string } | undefined {
  if (contribution.type !== 'desktop-window') return undefined;
  const body = (contribution as { readonly body?: unknown }).body;
  if (!body || typeof body !== 'object') return undefined;
  const { entrypoint, integrity } = body as Record<string, unknown>;
  return typeof entrypoint === 'string' && typeof integrity === 'string' ? { entrypoint, integrity } : undefined;
}

function contained(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export async function snapshotPluginSurfaceAssets(
  pkg: VerifiedPluginPackage,
  contributions: readonly (StaticContentProviderContribution | DesktopWindowContribution)[],
): Promise<ReadonlyMap<string, Buffer>> {
  await pkg.verifyIntegrity();
  const files = new Map<string, Buffer>();
  let totalBytes = 0;
  async function walk(directory: string): Promise<void> {
    if (!contained(pkg.rootDir, directory)) throw new Error('surface path escapes package');
    const stat = await lstat(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('surface root is not a physical directory');
    for (const name of await readdir(directory)) {
      const path = resolve(directory, name);
      const entry = await lstat(path);
      if (entry.isSymbolicLink()) throw new Error('surface contains a symlink');
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) {
        const key = relative(pkg.rootDir, path).split(sep).join('/');
        if (files.has(key)) continue;
        totalBytes += entry.size;
        if (totalBytes > 128 * 1024 * 1024 || files.size >= 4096) throw new Error('surface asset budget exceeded');
        files.set(key, await readBoundedPackageFile(pkg.rootDir, key, entry.size));
      } else throw new Error('surface contains a non-regular file');
    }
  }
  for (const contribution of contributions) {
    const entrypoint = contribution.surface.entrypoint;
    if (!/^[A-Za-z0-9._~-]+\/[A-Za-z0-9._~/-]+\.html$/.test(entrypoint) || entrypoint.split('/').includes('..')) {
      throw new Error('surface requires a package-local asset directory');
    }
    await walk(dirname(resolve(pkg.rootDir, entrypoint)));
    // F336: a living body entry (bridge 1.8.0) sits in the same directory and is verified the same way.
    const body = livingBodyEntry(contribution);
    for (const page of body ? [contribution.surface, body] : [contribution.surface]) {
      const bytes = files.get(page.entrypoint);
      if (!bytes || `sha256-${createHash('sha256').update(bytes).digest('base64')}` !== page.integrity) {
        throw new Error('surface integrity mismatch');
      }
    }
  }
  await pkg.verifyIntegrity();
  return files;
}
