import type { PluginManagerListItem, PluginPdlFragment } from '@cat-cafe/shared';
import { type PackageLoadStage, type RequestStageTracker, trackStage } from '../../../utils/request-stage-progress.js';
import { fetchOfficialPackageArchive } from '../bundled-package-source.js';
import { FilesystemVerifiedPluginPackageLocator } from '../external-runtime/filesystem-package-locator.js';
import type { PluginManifestValidator } from '../external-runtime/package-staging.js';
import type { PackageLocatePhase, PackageTreeSize } from '../external-runtime/package-staging-diagnostics.js';
import type { VerifiedPluginPackage, VerifiedPluginPackageLocator } from '../external-runtime/types.js';
import type { PluginInventoryStore } from '../host-inventory/ports.js';
import type { PluginPackageRecord } from '../host-inventory/types.js';
import { type OfficialPluginCatalogEntry, officialPluginPresentationMatches } from '../official-catalog.js';
import type { OfficialPluginCatalogProvider } from './official-catalog-provider.js';
import { PackageConsoleDiskCache } from './package-assets/console-disk-cache.js';
import {
  type PluginManagerInstalledIcon,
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
  PluginManagerInstalledIcon,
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
// Icons are immutable per digest, but the cache must stay bounded: a batch of installed
// ids is a small finite set, while arbitrary single-icon reads can name anything.
const MAX_ICON_CACHE_ENTRIES = 128;
let consoleLoadSequence = 0;

function copyIconAsset(asset: PluginManagerPackageAsset): PluginManagerPackageAsset {
  return { ...asset, bytes: Buffer.from(asset.bytes) };
}

type InstalledIdentity = ReturnType<typeof inventoryIdentity>;

function installedIconCacheKey(packageDigest: string, identity: InstalledIdentity): string {
  return JSON.stringify(['installed', packageDigest, identity.pluginId, identity.version, identity.icon ?? null]);
}

function isMissingIcon(error: unknown): boolean {
  return (
    error instanceof PluginManagerPackageAssetError &&
    (error.code === 'ASSET_NOT_FOUND' || error.code === 'PLUGIN_NOT_FOUND')
  );
}

/**
 * A declared-but-absent icon is immutable for its package digest, so remember the answer.
 * Unknown plugin ids are not remembered: arbitrary ids must not grow the cache.
 */
function isCacheableIconMiss(error: unknown): boolean {
  return error instanceof PluginManagerPackageAssetError && error.code === 'ASSET_NOT_FOUND';
}

export class PluginManagerPackageAssetService
  implements PluginManagerPackageAssetPort, PluginManagerPackageDocumentationPort
{
  private readonly fetchArchive: (entry: OfficialPluginCatalogEntry) => Promise<Uint8Array>;
  private readonly catalogPackages: FilesystemVerifiedPluginPackageLocator;
  private readonly readmeCache = new Map<string, Promise<string | undefined>>();
  private readonly iconCache = new Map<string, Promise<PluginManagerPackageAsset>>();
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
    if (installed) {
      const identity = inventoryIdentity(installed);
      return this.cachedIcon(installedIconCacheKey(installed.packageDigest, identity), () =>
        this.readInstalledIcon(installed, identity),
      );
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
      return this.cachedIcon(`repository:${pluginId}`, async () => {
        const asset = await this.options.repositoryAssets?.readIcon(pluginId);
        if (asset) return asset;
        throw new PluginManagerPackageAssetError('PLUGIN_NOT_FOUND', `unknown plugin ${pluginId}`);
      });
    }
    const catalogIcon = objectIcon(entry.presentation?.icon);
    return this.cachedIcon(`catalog:${entry.packageDigest}`, async () => {
      if (entry.presentation !== undefined && catalogIcon === undefined) {
        throw new PluginManagerPackageAssetError('ASSET_NOT_FOUND', 'plugin does not declare a package icon');
      }
      return this.readCatalogIcon(entry, catalogIcon);
    });
  }

  async readInstalledIcons(pluginIds: readonly string[]): Promise<readonly PluginManagerInstalledIcon[]> {
    if (pluginIds.length === 0) return [];
    const requested = new Set(pluginIds);
    // One authoritative snapshot: installed truth for this batch, never a catalog or repository probe.
    const snapshot = await this.options.inventory.snapshot();
    const packagesByDigest = new Map<string, PluginPackageRecord>(
      snapshot.packages.map((record) => [record.packageDigest, record] as const),
    );
    const installed = new Map<string, PluginPackageRecord>();
    for (const instance of snapshot.instances) {
      if (instance.lifecycleState !== 'installed' || !requested.has(instance.pluginId)) continue;
      const record = packagesByDigest.get(instance.packageDigest);
      if (record) installed.set(instance.pluginId, record);
    }
    const settled = await Promise.allSettled(
      [...installed].map(async ([pluginId, record]): Promise<PluginManagerInstalledIcon> => {
        // The cache key carries the current identity so a changed manifest cannot reuse an old read.
        const identity = inventoryIdentity(record);
        const asset = await this.cachedIcon(installedIconCacheKey(record.packageDigest, identity), () =>
          this.readInstalledIcon(record, identity),
        );
        return { pluginId, packageDigest: record.packageDigest, asset };
      }),
    );
    const icons: PluginManagerInstalledIcon[] = [];
    for (const result of settled) {
      if (result.status === 'fulfilled') {
        icons.push(result.value);
        continue;
      }
      // A missing declared icon is a normal omission; verification or read failures are not.
      if (isMissingIcon(result.reason)) continue;
      throw result.reason;
    }
    return icons;
  }

  private async readCatalogIcon(
    entry: OfficialPluginCatalogEntry,
    catalogIcon: ReturnType<typeof objectIcon>,
  ): Promise<PluginManagerPackageAsset> {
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

  /**
   * Icons are immutable for a package digest. Keep a successful read (and a definitive
   * missing-icon answer) so a list render does not re-open the archive once per image, while
   * evicting every other failure so a repaired package or transient read can recover.
   */
  private cachedIcon(
    identity: string,
    load: () => Promise<PluginManagerPackageAsset>,
  ): Promise<PluginManagerPackageAsset> {
    const existing = this.iconCache.get(identity);
    if (existing) {
      // Refresh recency so a bounded cache evicts the least recently used icon.
      this.iconCache.delete(identity);
      this.iconCache.set(identity, existing);
      return existing.then(copyIconAsset);
    }
    const pending = load().catch((error: unknown) => {
      if (!isCacheableIconMiss(error)) this.iconCache.delete(identity);
      throw error;
    });
    this.iconCache.set(identity, pending);
    if (this.iconCache.size > MAX_ICON_CACHE_ENTRIES) {
      const oldest = this.iconCache.keys().next();
      if (!oldest.done) this.iconCache.delete(oldest.value);
    }
    return pending.then(copyIconAsset);
  }

  private async readInstalledIcon(
    installed: PluginPackageRecord,
    expected: InstalledIdentity = inventoryIdentity(installed),
  ): Promise<PluginManagerPackageAsset> {
    if (this.options.packages.readInstalledStaticFile) {
      try {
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
      return await readVerifiedIcon(located, expected);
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

  async readConsolePdl(
    packageDigest: string,
    declared?: boolean,
  ): Promise<NonNullable<PluginManagerListItem['consolePdl']>> {
    const receipt = (await this.consoleDiskCache.read(packageDigest, true))?.receipt;
    if (receipt) return receipt.hasConsole ? 'present' : 'none';
    // Bundled packages record console files in the build-time index. Answer from
    // that declaration instead of unzipping every installed package during the
    // first list; registry packages without a receipt stay `unknown`.
    if (declared !== undefined) return declared ? 'present' : 'none';
    return 'unknown';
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
    if (!installed) return {};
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
