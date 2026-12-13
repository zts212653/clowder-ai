import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { PluginManifest } from '@clowder-ai/plugin-contract';
import { packageArchiveIdentity, RetainedPackageStageCache } from '../package-resolution/retained-package-stage.js';
import type { PluginManifestValidator } from './package-staging.js';
import { stageVerifiedPackageArchive } from './package-staging.js';
import type { PackageLocatePhase, PackageTreeSize } from './package-staging-diagnostics.js';
import { readVerifiedPackageConsoleFiles, readVerifiedPackageStaticFile } from './package-static-file.js';
import {
  type VerifiedPluginPackage,
  type VerifiedPluginPackageLocator,
  type VerifiedPluginStaticFile,
} from './types.js';

export interface FilesystemVerifiedPluginPackageLocatorOptions {
  readonly tarBin?: string;
  readonly temporaryEditorStage?: boolean;
  readonly validateManifest?: PluginManifestValidator;
}

export function packageDirectoryName(packageDigest: string): string {
  return createHash('sha256').update(packageDigest, 'utf8').digest('hex');
}

export class FilesystemVerifiedPluginPackageLocator implements VerifiedPluginPackageLocator {
  readonly packagesRoot: string;
  private readonly tarBin: string;
  private readonly temporaryEditorStage: boolean;
  private readonly validateManifest: PluginManifestValidator | undefined;
  private readonly retainedStages = new RetainedPackageStageCache<VerifiedPluginPackage>();

  constructor(packagesRoot: string, options: FilesystemVerifiedPluginPackageLocatorOptions = {}) {
    this.packagesRoot = resolve(packagesRoot);
    this.tarBin = options.tarBin?.trim() || 'tar';
    this.temporaryEditorStage = options.temporaryEditorStage === true;
    this.validateManifest = options.validateManifest;
  }

  packageRoot(packageDigest: string): string {
    return resolve(this.packagesRoot, packageDirectoryName(packageDigest));
  }

  async resolveInstalledPackage(
    packageDigest: string,
    onLocatePhase?: (phase: PackageLocatePhase) => void,
    onTreeProgress?: (size: Readonly<PackageTreeSize>) => void,
    signal?: AbortSignal,
    options: { retain?: boolean } = {},
  ): Promise<VerifiedPluginPackage> {
    const create = () =>
      stageVerifiedPackageArchive({
        artifactRoot: this.packageRoot(packageDigest),
        packagesRoot: this.packagesRoot,
        temporaryEditorStage: this.temporaryEditorStage,
        packageDigest,
        tarBin: this.tarBin,
        ...(signal ? { signal } : {}),
        ...(onLocatePhase === undefined ? {} : { onLocatePhase }),
        ...(onTreeProgress === undefined ? {} : { onTreeProgress }),
        ...(this.validateManifest === undefined ? {} : { validateManifest: this.validateManifest }),
      });
    if (!options.retain) return create();
    const archiveIdentity = await packageArchiveIdentity(this.packagesRoot, packageDigest).catch(() => undefined);
    // Missing/replaced archive: let the normal staging path produce its canonical error.
    if (archiveIdentity === undefined) return create();
    return this.retainedStages.acquire(packageDigest, archiveIdentity, create);
  }

  /** Uninstall/update hook: a removed archive must not revive its retained stage. */
  async invalidateRetained(packageDigest: string): Promise<void> {
    await this.retainedStages.invalidate(packageDigest);
  }

  /** Host shutdown: remove every idle retained stage before the process exits. */
  async clearRetained(): Promise<void> {
    await this.retainedStages.clear();
  }

  readInstalledStaticFile(
    packageDigest: string,
    selectFile: (manifest: PluginManifest) => string,
  ): Promise<VerifiedPluginStaticFile> {
    return readVerifiedPackageStaticFile({
      artifactRoot: this.packageRoot(packageDigest),
      packagesRoot: this.packagesRoot,
      packageDigest,
      tarBin: this.tarBin,
      selectFile,
      ...(this.validateManifest === undefined ? {} : { validateManifest: this.validateManifest }),
    });
  }

  readInstalledConsoleFiles(packageDigest: string) {
    return readVerifiedPackageConsoleFiles({
      artifactRoot: this.packageRoot(packageDigest),
      packagesRoot: this.packagesRoot,
      packageDigest,
      ...(this.validateManifest === undefined ? {} : { validateManifest: this.validateManifest }),
    });
  }

  async readArchiveStaticFile(
    packageDigest: string,
    bytes: Uint8Array,
    selectFile: (manifest: PluginManifest) => string,
  ): Promise<VerifiedPluginStaticFile> {
    await mkdir(this.packagesRoot, { recursive: true, mode: 0o700 });
    const candidate = await mkdtemp(resolve(this.packagesRoot, '.static-candidate-'));
    try {
      await writeFile(resolve(candidate, 'package.tgz'), bytes, { mode: 0o600, flag: 'wx' });
      return await readVerifiedPackageStaticFile({
        artifactRoot: candidate,
        packagesRoot: this.packagesRoot,
        packageDigest,
        tarBin: this.tarBin,
        selectFile,
        ...(this.validateManifest === undefined ? {} : { validateManifest: this.validateManifest }),
      });
    } finally {
      await rm(candidate, { recursive: true, force: true });
    }
  }

  /**
   * Verify untrusted candidate bytes in a private disposable artifact root.
   * Only the caller can publish those bytes into the immutable package cache
   * after manifest/schema policy has also passed.
   */
  async resolvePackageArchiveBytes(packageDigest: string, bytes: Uint8Array): Promise<VerifiedPluginPackage> {
    await mkdir(this.packagesRoot, { recursive: true, mode: 0o700 });
    const candidateRoot = await mkdtemp(resolve(this.packagesRoot, '.admission-'));
    try {
      await writeFile(resolve(candidateRoot, 'package.tgz'), bytes, { mode: 0o600, flag: 'wx' });
      const located = await stageVerifiedPackageArchive({
        artifactRoot: candidateRoot,
        packagesRoot: this.packagesRoot,
        packageDigest,
        tarBin: this.tarBin,
        ...(this.validateManifest === undefined ? {} : { validateManifest: this.validateManifest }),
      });
      let released = false;
      return {
        ...located,
        release: async () => {
          if (released) return;
          released = true;
          try {
            await located.release();
          } finally {
            await rm(candidateRoot, { recursive: true, force: true });
          }
        },
      };
    } catch (error) {
      await rm(candidateRoot, { recursive: true, force: true });
      throw error;
    }
  }
}
