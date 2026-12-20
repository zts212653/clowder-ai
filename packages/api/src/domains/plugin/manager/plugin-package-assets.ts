import { isDeepStrictEqual } from 'node:util';
import type { PluginManagerListItem, PluginPdlFragment } from '@cat-cafe/shared';
import { type PackageLoadStage, type RequestStageTracker, trackStage } from '../../../utils/request-stage-progress.js';
import { fetchOfficialPackageArchive } from '../bundled-package-source.js';
import { FilesystemVerifiedPluginPackageLocator } from '../external-runtime/filesystem-package-locator.js';
import type { PluginManifestValidator } from '../external-runtime/package-staging.js';
import type { PackageLocatePhase, PackageTreeSize } from '../external-runtime/package-staging-diagnostics.js';
import type { VerifiedPluginPackage, VerifiedPluginPackageLocator } from '../external-runtime/types.js';
import type { PluginInventoryStore } from '../host-inventory/ports.js';
import type { PluginPackageRecord } from '../host-inventory/types.js';
import { LEGACY_BUNDLED_MANIFESTS } from '../legacy-bundled-manifests.js';
import {
  bundledManifestDigest,
  type OfficialPluginCatalogEntry,
  officialPluginPresentationMatches,
} from '../official-catalog.js';
import type { OfficialPluginCatalogProvider } from './official-catalog-provider.js';
import { PackageConsoleDiskCache } from './package-assets/console-disk-cache.js';
import {
  type PluginManagerPackageAsset,
  PluginManagerPackageAssetError,
  type PluginManagerPackageAssetPort,
  type PluginManagerPackageDocumentationPort,
} from './package-assets/contract.js';
import {
  inventoryIdentity,
  objectIcon,
  pluginIconAsset,
  readStaticPackageConsole,
  readStaticPackageReadme,
  readVerifiedConsole,
  readVerifiedIcon,
  readVerifiedReadme,
  verifiedPackageIcon,
} from './package-assets/validation.js';

export type {
  PluginManagerPackageAsset,
  PluginManagerPackageAssetErrorCode,
  PluginManagerPackageAssetPort,
  PluginManagerPackageDocumentationPort,
} from './package-assets/contract.js';
export { PluginManagerPackageAssetError } from './package-assets/contract.js';
export { pluginIconAsset } from './package-assets/validation.js';

export interface PluginManagerPackageAssetServiceOptions {
  readonly inventory: Pick<PluginInventoryStore, 'snapshot'>;
  readonly packages: VerifiedPluginPackageLocator;
  readonly packagesRoot: string;
  readonly catalog: OfficialPluginCatalogProvider;
  readonly fetchArchive?: (entry: OfficialPluginCatalogEntry) => Promise<Uint8Array>;
  readonly validateManifest?: PluginManifestValidator;
  readonly repositoryAssets?: {
    readIcon(pluginId: string): Promise<PluginManagerPackageAsset | undefined>;
    readReadme(pluginId: string): Promise<string | undefined>;
  };
}

type PluginConsoleFiles = { pdl?: PluginPdlFragment } & Pick<PluginPdlFragment, 'components' | 'i18n'>;

interface ConsoleLoadProgress {
  readonly id: number;
  active: { name: PackageLoadStage; startedAt: number } | undefined;
  tree?: Readonly<PackageTreeSize>;
  locate:
    | {
        name: PackageLocatePhase;
        startedAt: number;
        completed: { name: PackageLocatePhase; ms: number }[];
      }
    | undefined;
}

// Leave a slot for healthy reads while two cold archives are still staging.
const CONSOLE_LOAD_CONCURRENCY = 3;
let consoleLoadSequence = 0;

function isManifestOnlyBundledPackage(installed: PluginPackageRecord): boolean {
  if (installed.packageState !== 'installed') return false;
  const { manifest, pluginId, version, packageDigest, provenance } = installed;
  if (provenance && (provenance.kind !== 'catalog' || provenance.dependencyClosure !== undefined)) return false;
  // Historical bundled installs registered a manifest digest without publishing an archive.
  return LEGACY_BUNDLED_MANIFESTS.some(
    (legacy) =>
      legacy.pluginId === pluginId &&
      legacy.version === version &&
      isDeepStrictEqual(legacy, manifest) &&
      bundledManifestDigest(legacy) === packageDigest,
  );
}

export class PluginManagerPackageAssetService
  implements PluginManagerPackageAssetPort, PluginManagerPackageDocumentationPort
{
  private readonly fetchArchive: (entry: OfficialPluginCatalogEntry) => Promise<Uint8Array>;
  private readonly catalogPackages: FilesystemVerifiedPluginPackageLocator;
  private readonly readmeCache = new Map<string, Promise<string | undefined>>();
  private readonly consoleDiskCache: PackageConsoleDiskCache;
  private readonly consoleCache = new Map<
    string,
    { result: Promise<PluginConsoleFiles>; progress: ConsoleLoadProgress }
  >();

  private activeConsoleLoads = 0;
  private readonly consoleLoadWaiters: (() => void)[] = [];

  constructor(private readonly options: PluginManagerPackageAssetServiceOptions) {
    this.fetchArchive = options.fetchArchive ?? fetchOfficialPackageArchive;
    this.consoleDiskCache = new PackageConsoleDiskCache(options.packagesRoot);
    this.catalogPackages = new FilesystemVerifiedPluginPackageLocator(options.packagesRoot, {
      ...(options.validateManifest === undefined ? {} : { validateManifest: options.validateManifest }),
    });
  }

  async readIcon(pluginId: string): Promise<PluginManagerPackageAsset> {
    const snapshot = await this.options.inventory.snapshot({ pluginId });
    const instance = snapshot.instances.find(
      (candidate) => candidate.pluginId === pluginId && candidate.lifecycleState === 'installed',
    );
    const installed = instance
      ? snapshot.packages.find((candidate) => candidate.packageDigest === instance.packageDigest)
      : undefined;
    if (installed) return this.readInstalledIcon(installed);

    let entry: OfficialPluginCatalogEntry | undefined;
    try {
      entry = (await this.options.catalog.snapshot()).entries.find((candidate) => candidate.pluginId === pluginId);
    } catch (error) {
      throw new PluginManagerPackageAssetError('CATALOG_UNAVAILABLE', 'plugin catalog is unavailable', {
        cause: error,
      });
    }
    if (!entry) {
      const asset = await this.options.repositoryAssets?.readIcon(pluginId);
      if (asset) return asset;
      throw new PluginManagerPackageAssetError('PLUGIN_NOT_FOUND', `unknown plugin ${pluginId}`);
    }
    const catalogIcon = objectIcon(entry.presentation?.icon);
    if (entry.presentation !== undefined && catalogIcon === undefined) {
      throw new PluginManagerPackageAssetError('ASSET_NOT_FOUND', 'plugin does not declare a package icon');
    }

    try {
      const expected = {
        pluginId: entry.pluginId,
        version: entry.version,
        ...(catalogIcon === undefined ? {} : { icon: catalogIcon }),
      };
      const file = await this.catalogPackages.readArchiveStaticFile(
        entry.packageDigest,
        await this.fetchArchive(entry),
        (manifest) => {
          if (!officialPluginPresentationMatches(entry, manifest)) {
            throw new PluginManagerPackageAssetError(
              'INVALID_ASSET',
              'package presentation metadata does not match catalog truth',
            );
          }
          return verifiedPackageIcon(manifest, expected).src;
        },
      );
      if (!file.bytes)
        throw new PluginManagerPackageAssetError('ASSET_NOT_FOUND', 'declared plugin icon is unavailable');
      return pluginIconAsset(verifiedPackageIcon(file.manifest, expected).type, file.bytes);
    } catch (error) {
      if (error instanceof PluginManagerPackageAssetError) throw error;
      throw new PluginManagerPackageAssetError('INVALID_ASSET', 'catalog plugin package could not be verified', {
        cause: error,
      });
    }
  }

  private async readInstalledIcon(installed: PluginPackageRecord): Promise<PluginManagerPackageAsset> {
    if (this.options.packages.readInstalledStaticFile) {
      try {
        const expected = inventoryIdentity(installed);
        const file = await this.options.packages.readInstalledStaticFile(
          installed.packageDigest,
          (manifest) => verifiedPackageIcon(manifest, expected).src,
        );
        if (!file.bytes)
          throw new PluginManagerPackageAssetError('ASSET_NOT_FOUND', 'declared plugin icon is unavailable');
        return pluginIconAsset(verifiedPackageIcon(file.manifest, expected).type, file.bytes);
      } catch (error) {
        if (error instanceof PluginManagerPackageAssetError) throw error;
        throw new PluginManagerPackageAssetError('INVALID_ASSET', 'installed plugin icon could not be verified', {
          cause: error,
        });
      }
    }
    const located = await this.options.packages.resolveInstalledPackage(installed.packageDigest).catch((error) => {
      throw new PluginManagerPackageAssetError('INVALID_ASSET', 'installed plugin package could not be verified', {
        cause: error,
      });
    });
    try {
      return await readVerifiedIcon(located, inventoryIdentity(installed));
    } finally {
      await located.release();
    }
  }

  private async withConsoleLoadSlot<T>(read: () => Promise<T>): Promise<T> {
    if (this.activeConsoleLoads < CONSOLE_LOAD_CONCURRENCY) this.activeConsoleLoads++;
    else await new Promise<void>((resolve) => this.consoleLoadWaiters.push(resolve));
    try {
      return await read();
    } finally {
      const next = this.consoleLoadWaiters.shift();
      if (next) next();
      else this.activeConsoleLoads--;
    }
  }

  async readConsolePdl(packageDigest: string): Promise<NonNullable<PluginManagerListItem['consolePdl']>> {
    const receipt = (await this.consoleDiskCache.read(packageDigest, true))?.receipt;
    return receipt ? (receipt.hasConsole ? 'present' : 'none') : 'unknown';
  }

  /** The installed package's console files (app.js, i18n), read beside its manifest's pdl section. */
  async readConsole(pluginId: string, stage?: RequestStageTracker): Promise<PluginConsoleFiles> {
    const snapshot = await trackStage(stage, 'console_inventory', () => this.options.inventory.snapshot({ pluginId }));
    const instance = snapshot.instances.find(
      (candidate) => candidate.pluginId === pluginId && candidate.lifecycleState === 'installed',
    );
    const installed = instance
      ? snapshot.packages.find((candidate) => candidate.packageDigest === instance.packageDigest)
      : undefined;
    if (!installed || isManifestOnlyBundledPackage(installed)) return {};
    const { packageDigest } = installed;
    let load = this.consoleCache.get(packageDigest);
    const state = load ? 'shared' : 'new';
    if (!load) {
      const progress: ConsoleLoadProgress = {
        id: ++consoleLoadSequence,
        active: { name: 'queued', startedAt: performance.now() },
        locate: undefined,
      };
      const advance = (name: PackageLoadStage) => {
        progress.locate = undefined;
        progress.active = { name, startedAt: performance.now() };
      };
      const advanceLocate = (name: PackageLocatePhase) => {
        const now = performance.now();
        const previous = progress.locate;
        const completed = previous?.completed ?? [];
        if (previous) completed.push({ name: previous.name, ms: Math.round(now - previous.startedAt) });
        progress.locate = { name, startedAt: now, completed };
      };
      const result = this.withConsoleLoadSlot(async () => {
        if (this.options.packages.readInstalledConsoleFiles) {
          advance('read');
          const cached = await this.consoleDiskCache.read(packageDigest);
          if (cached?.files) return cached.files;
          const files = await this.options.packages.readInstalledConsoleFiles(packageDigest);
          const projection = readStaticPackageConsole(files, inventoryIdentity(installed));
          if (files.archiveIdentity) {
            await this.consoleDiskCache.write(packageDigest, files.archiveIdentity, projection).catch(() => undefined);
          }
          return projection;
        }
        advance('locate');
        const located = await this.options.packages.resolveInstalledPackage(packageDigest, advanceLocate, (tree) => {
          progress.tree = tree;
        });
        try {
          return await readVerifiedConsole(located, inventoryIdentity(installed), advance);
        } finally {
          advance('release');
          await located.release();
        }
      }).then(
        (files) => {
          progress.active = undefined;
          if (this.options.packages.readInstalledConsoleFiles) this.consoleCache.delete(packageDigest);
          return files;
        },
        (error: unknown) => {
          progress.active = undefined;
          progress.locate = undefined;
          this.consoleCache.delete(packageDigest);
          throw error;
        },
      );
      load = { result, progress };
      this.consoleCache.set(packageDigest, load);
    }
    // The shared load owns its progress, so a retry can still see it after the first request closes.
    const { result, progress } = load;
    return trackStage(
      stage,
      'package_read',
      () => result,
      (now) => {
        const { active, locate } = progress;
        if (!active) return undefined;
        return {
          id: progress.id,
          pluginId,
          packageDigest,
          ...(progress.tree === undefined ? {} : { tree: { ...progress.tree } }),
          state,
          current: { name: active.name, elapsedMs: Math.max(0, Math.round(now - active.startedAt)) },
          ...(locate === undefined
            ? {}
            : {
                locate: {
                  current: { name: locate.name, elapsedMs: Math.round(now - locate.startedAt) },
                  completed: [...locate.completed],
                },
              }),
        };
      },
    );
  }

  async readReadme(pluginId: string): Promise<string | undefined> {
    const snapshot = await this.options.inventory.snapshot({ pluginId });
    const instance = snapshot.instances.find(
      (candidate) => candidate.pluginId === pluginId && candidate.lifecycleState === 'installed',
    );
    const installed = instance
      ? snapshot.packages.find((candidate) => candidate.packageDigest === instance.packageDigest)
      : undefined;
    if (installed) {
      return this.cached(this.readmeCache, installed.packageDigest, async () => {
        if (this.options.packages.readInstalledStaticFile) {
          const file = await this.options.packages
            .readInstalledStaticFile(installed.packageDigest, () => 'README.md')
            .catch((error) => {
              throw new PluginManagerPackageAssetError(
                'INVALID_ASSET',
                'installed plugin README could not be verified',
                { cause: error },
              );
            });
          return readStaticPackageReadme(file, inventoryIdentity(installed));
        }
        const located = await this.options.packages.resolveInstalledPackage(installed.packageDigest).catch((error) => {
          throw new PluginManagerPackageAssetError('INVALID_ASSET', 'installed plugin package could not be verified', {
            cause: error,
          });
        });
        try {
          return await readVerifiedReadme(located, inventoryIdentity(installed));
        } finally {
          await located.release();
        }
      });
    }

    let entry: OfficialPluginCatalogEntry | undefined;
    try {
      entry = (await this.options.catalog.snapshot()).entries.find((candidate) => candidate.pluginId === pluginId);
    } catch (error) {
      throw new PluginManagerPackageAssetError('CATALOG_UNAVAILABLE', 'plugin catalog is unavailable', {
        cause: error,
      });
    }
    if (!entry) {
      if (this.options.repositoryAssets) return this.options.repositoryAssets.readReadme(pluginId);
      throw new PluginManagerPackageAssetError('PLUGIN_NOT_FOUND', `unknown plugin ${pluginId}`);
    }
    return this.cached(this.readmeCache, entry.packageDigest, async () => {
      let located: VerifiedPluginPackage;
      try {
        located = await this.catalogPackages.resolvePackageArchiveBytes(
          entry.packageDigest,
          await this.fetchArchive(entry),
        );
      } catch (error) {
        throw new PluginManagerPackageAssetError('INVALID_ASSET', 'catalog plugin package could not be verified', {
          cause: error,
        });
      }
      try {
        if (!officialPluginPresentationMatches(entry, located.manifest)) {
          throw new PluginManagerPackageAssetError(
            'INVALID_ASSET',
            'package presentation metadata does not match catalog truth',
          );
        }
        return await readVerifiedReadme(located, { pluginId: entry.pluginId, version: entry.version });
      } finally {
        await located.release();
      }
    });
  }

  /** An installed package's files are fixed by its digest: read and verify them once. */
  private cached<T>(cache: Map<string, Promise<T>>, packageDigest: string, load: () => Promise<T>): Promise<T> {
    const existing = cache.get(packageDigest);
    if (existing) return existing;
    const pending = load().catch((error) => {
      cache.delete(packageDigest);
      throw error;
    });
    cache.set(packageDigest, pending);
    return pending;
  }
}
