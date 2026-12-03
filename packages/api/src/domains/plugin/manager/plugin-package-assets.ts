import type { PluginPdlFragment } from '@cat-cafe/shared';
import { fetchOfficialPackageArchive } from '../bundled-package-source.js';
import { FilesystemVerifiedPluginPackageLocator } from '../external-runtime/filesystem-package-locator.js';
import type { PluginManifestValidator } from '../external-runtime/package-staging.js';
import type { VerifiedPluginPackage, VerifiedPluginPackageLocator } from '../external-runtime/types.js';
import type { PluginInventoryStore } from '../host-inventory/ports.js';
import type { PluginPackageRecord } from '../host-inventory/types.js';
import { type OfficialPluginCatalogEntry, officialPluginPresentationMatches } from '../official-catalog.js';
import type { OfficialPluginCatalogProvider } from './official-catalog-provider.js';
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

// Two slow archives can occupy slots while the third continues through the list.
const CONSOLE_LOAD_CONCURRENCY = 3;

export class PluginManagerPackageAssetService
  implements PluginManagerPackageAssetPort, PluginManagerPackageDocumentationPort
{
  private readonly fetchArchive: (entry: OfficialPluginCatalogEntry) => Promise<Uint8Array>;
  private readonly catalogPackages: FilesystemVerifiedPluginPackageLocator;
  private readonly readmeCache = new Map<string, Promise<string | undefined>>();
  private readonly consoleCache = new Map<string, Promise<PluginConsoleFiles>>();

  private activeConsoleLoads = 0;
  private readonly consoleLoadWaiters: (() => void)[] = [];

  constructor(private readonly options: PluginManagerPackageAssetServiceOptions) {
    this.fetchArchive = options.fetchArchive ?? fetchOfficialPackageArchive;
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

  /** The installed package's console files (app.js, i18n), read beside its manifest's pdl section. */
  async readConsole(pluginId: string): Promise<PluginConsoleFiles> {
    const snapshot = await this.options.inventory.snapshot({ pluginId });
    const instance = snapshot.instances.find(
      (candidate) => candidate.pluginId === pluginId && candidate.lifecycleState === 'installed',
    );
    const installed = instance
      ? snapshot.packages.find((candidate) => candidate.packageDigest === instance.packageDigest)
      : undefined;
    if (!installed) return {};
    return this.cached(this.consoleCache, installed.packageDigest, () =>
      this.withConsoleLoadSlot(async () => {
        if (this.options.packages.readInstalledConsoleFiles) {
          const files = await this.options.packages.readInstalledConsoleFiles(installed.packageDigest);
          return readStaticPackageConsole(files, inventoryIdentity(installed));
        }
        const located = await this.options.packages.resolveInstalledPackage(installed.packageDigest);
        try {
          return await readVerifiedConsole(located, inventoryIdentity(installed));
        } finally {
          await located.release();
        }
      }),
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
                {
                  cause: error,
                },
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
