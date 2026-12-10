import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fetchOfficialPackageArchive, registeredBundledArchive } from './bundled-package-source.js';
import { BUNDLED_AGENT_DEFINITIONS } from './bundled-plugin-definitions.js';
import { isStaticContentProviderType, staticContentProviderContributions } from './content-editor-runtime/admission.js';
import { preflightAgentAdapterActivation } from './declared/agent-adapter/agent-adapter-activation-preflight.js';
import { readAgentClientMetadata } from './declared/agent-client-metadata.js';
import { desktopWindowContribution } from './desktop-window-runtime/admission.js';
import { FilesystemVerifiedPluginPackageLocator, type VerifiedPluginPackage } from './external-runtime/index.js';
import type { PluginManifestValidator } from './external-runtime/package-staging.js';
import { reportPackageArchiveFailure } from './external-runtime/package-staging-diagnostics.js';
import { snapshotPluginSurfaceAssets } from './external-runtime/package-surface-assets.js';
import type { HostInventoryControlPlane } from './host-inventory/control-plane.js';
import { requireExecutableManifest } from './host-inventory/stored-manifest.js';
import {
  type InventoryMutationResult,
  type PackageAdmissionCandidate,
  PluginInventoryError,
  type PluginPackageRecord,
} from './host-inventory/types.js';
import { LEGACY_BUNDLED_MANIFESTS } from './legacy-bundled-manifests.js';
import {
  compareOfficialPluginVersions,
  type OfficialPluginCatalogProvider,
  type OfficialPluginCatalogSnapshot,
  StaticOfficialPluginCatalog,
} from './manager/official-catalog-provider.js';
import {
  type PluginPackageQuarantineFailureCode,
  type PluginPackageQuarantineRecorder,
  quarantineFailureCodeFromInventoryError,
} from './manager/plugin-package-quarantine.js';
import {
  bundledManifestDigest,
  OFFICIAL_PLUGIN_CATALOG,
  type OfficialPluginCatalogEntry,
  officialPluginPresentationMatches,
} from './official-catalog.js';
import {
  MAX_OFFICIAL_PACKAGE_BYTES,
  publishPluginPackageArchive,
  verifyPluginPackageDigest,
} from './official-package-archive.js';
import { OfficialPluginInstallError, throwDataDirectoryConflict } from './official-package-errors.js';
import { readPackageCapabilityRejection } from './read-package-capabilities.js';

export interface OfficialPluginPackageInstallerOptions {
  readonly inventory: HostInventoryControlPlane;
  readonly packagesRoot: string;
  readonly catalog?: readonly OfficialPluginCatalogEntry[];
  readonly catalogProvider?: OfficialPluginCatalogProvider;
  readonly fetchArchive?: (entry: OfficialPluginCatalogEntry, signal?: AbortSignal) => Promise<Uint8Array>;
  readonly prepareDesktopComponent?: () => Promise<void>;
  readonly validateManifest?: PluginManifestValidator;
  readonly quarantine?: PluginPackageQuarantineRecorder;
}

export interface OfficialPluginReleaseFence {
  readonly version: string;
  readonly packageDigest: string;
}

function assertExpectedRelease(entry: OfficialPluginCatalogEntry, expectedRelease: OfficialPluginReleaseFence): void {
  if (entry.version !== expectedRelease.version || entry.packageDigest !== expectedRelease.packageDigest) {
    throw new OfficialPluginInstallError('STALE_CATALOG', 'official catalog changed after owner confirmation');
  }
}

function assertInstalledPackageVersion(entry: OfficialPluginCatalogEntry, installedVersion: string | undefined): void {
  if (installedVersion !== entry.version) {
    throw new OfficialPluginInstallError(
      'PACKAGE_VERSION_MISMATCH',
      'installed package identity does not match the official catalog release',
    );
  }
}

function pathInside(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

async function readDeclaredSignalSchemas(
  rootDir: string,
  manifest: { readonly signals?: { readonly provides?: readonly { readonly schemaRef: string }[] } },
): Promise<PluginPackageRecord['signalSchemas']> {
  const catalog: Record<string, Readonly<Record<string, unknown>>> = {};
  for (const declaration of manifest.signals?.provides ?? []) {
    const schemaPath = resolve(rootDir, declaration.schemaRef);
    if (!pathInside(rootDir, schemaPath)) {
      throw new OfficialPluginInstallError('INVALID_PACKAGE_SCHEMA', 'declared package schema escapes package root');
    }
    try {
      const stat = await lstat(schemaPath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error('schema is not a regular file');
      }
      const parsed: unknown = JSON.parse(await readFile(schemaPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('schema root is not an object');
      }
      catalog[declaration.schemaRef] = parsed as Record<string, unknown>;
    } catch (error) {
      throw new OfficialPluginInstallError(
        'INVALID_PACKAGE_SCHEMA',
        `declared package schema ${declaration.schemaRef} is unreadable`,
        { cause: error },
      );
    }
  }
  return catalog;
}

export class OfficialPluginPackageInstaller {
  private readonly catalogProvider: OfficialPluginCatalogProvider;
  private readonly fetchArchive: (entry: OfficialPluginCatalogEntry, signal?: AbortSignal) => Promise<Uint8Array>;
  private readonly packagesRoot: string;

  constructor(private readonly options: OfficialPluginPackageInstallerOptions) {
    this.catalogProvider =
      options.catalogProvider ?? new StaticOfficialPluginCatalog(options.catalog ?? OFFICIAL_PLUGIN_CATALOG);
    this.fetchArchive = options.fetchArchive ?? fetchOfficialPackageArchive;
    this.packagesRoot = resolve(options.packagesRoot);
  }

  async install(
    catalogId: string,
    expectedRelease: OfficialPluginReleaseFence,
    admitVerified?: (candidate: PackageAdmissionCandidate) => Promise<InventoryMutationResult>,
  ) {
    const entry = await this.catalogEntry(catalogId);
    return this.installEntry(entry, expectedRelease, admitVerified);
  }

  /** Keeps one already-validated catalog operation on the snapshot that selected its release. */
  async installFromSnapshot(
    snapshot: OfficialPluginCatalogSnapshot,
    catalogId: string,
    expectedRelease: OfficialPluginReleaseFence,
    admitVerified?: (candidate: PackageAdmissionCandidate) => Promise<InventoryMutationResult>,
    signal?: AbortSignal,
  ) {
    if (snapshot.status !== 'fresh') {
      throw new OfficialPluginInstallError('STALE_CATALOG', 'official catalog snapshot is not current');
    }
    const entry = snapshot.entries.find((candidate) => candidate.catalogId === catalogId);
    if (!entry) {
      throw new OfficialPluginInstallError('UNKNOWN_CATALOG_ID', `unknown official plugin ${catalogId}`);
    }
    return this.installEntry(entry, expectedRelease, admitVerified, signal);
  }

  private async installEntry(
    entry: OfficialPluginCatalogEntry,
    expectedRelease: OfficialPluginReleaseFence,
    admitVerified?: (candidate: PackageAdmissionCandidate) => Promise<InventoryMutationResult>,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    assertExpectedRelease(entry, expectedRelease);
    const existing = await this.existingExactInstall(entry);
    if (existing) {
      const snapshot = await this.options.inventory.store.snapshot({
        pluginId: entry.pluginId,
        packageDigests: [entry.packageDigest],
      });
      const installed = snapshot.packages.find((pkg) => pkg.packageDigest === entry.packageDigest);
      if (
        !installed?.manifest ||
        !desktopWindowContribution(installed.manifest) ||
        !this.options.prepareDesktopComponent
      )
        return existing;
      // Explicit reinstall also repairs an absent Host desktop component, using
      // the same verified archive and current catalog release fence.
      return this.withVerifiedPackage(entry, async () => existing, false, signal);
    }

    // The Manager's replacement callback shares rollback with local admission, but
    // official releases still obey inventory-backed continuity after Host restart.
    const replacing = admitVerified !== undefined && (await this.assertNewerReplacement(entry));
    try {
      return await this.withVerifiedPackage(
        entry,
        async (candidate) => {
          if (admitVerified) return admitVerified(candidate);
          try {
            return await this.options.inventory.installPackage(candidate);
          } catch (error) {
            if (error instanceof PluginInventoryError && error.code === 'PACKAGE_ALREADY_INSTALLED') {
              const raced = await this.existingExactInstall(entry);
              if (raced) return raced;
            }
            throwDataDirectoryConflict(error);
            throw new OfficialPluginInstallError('INVENTORY_REJECTED', 'official package inventory admission failed', {
              cause: error,
            });
          }
        },
        replacing,
        signal,
      );
    } catch (error) {
      signal?.throwIfAborted();
      await this.recordQuarantine(entry, error);
      throw error;
    }
  }

  async update(
    catalogId: string,
    pluginInstanceId: string,
    expectedLifecycleRevision: number,
    expectedRelease: OfficialPluginReleaseFence,
  ) {
    const entry = await this.catalogEntry(catalogId);
    assertExpectedRelease(entry, expectedRelease);
    const snapshot = await this.options.inventory.store.snapshot({
      pluginId: entry.pluginId,
      packageDigests: [entry.packageDigest],
    });
    const instance = snapshot.instances.find((candidate) => candidate.pluginInstanceId === pluginInstanceId);
    const current = snapshot.instances.find(
      (candidate) => candidate.pluginId === entry.pluginId && candidate.lifecycleState === 'installed',
    );
    if (!instance || current?.pluginInstanceId !== instance.pluginInstanceId || instance.pluginId !== entry.pluginId) {
      throw new OfficialPluginInstallError('INSTANCE_NOT_FOUND', 'official plugin instance is not current');
    }
    if (instance.lifecycleRevision !== expectedLifecycleRevision) {
      throw new OfficialPluginInstallError(
        'STALE_REVISION',
        `expected lifecycle revision ${expectedLifecycleRevision}, current ${instance.lifecycleRevision}`,
      );
    }
    const installedPackage = snapshot.packages.find((candidate) => candidate.packageDigest === instance.packageDigest);
    if (instance.packageDigest === entry.packageDigest) {
      assertInstalledPackageVersion(entry, installedPackage?.version);
      if (installedPackage) requireExecutableManifest(installedPackage);
      return {
        pluginInstanceId,
        packageDigest: instance.packageDigest,
      };
    }
    const versionComparison = installedPackage
      ? compareOfficialPluginVersions(entry.version, installedPackage.version)
      : undefined;
    if (versionComparison === undefined || versionComparison <= 0) {
      throw new OfficialPluginInstallError(
        'UPDATE_NOT_NEWER',
        'official catalog release is not newer than the installed package',
      );
    }
    if (
      !['stopped', 'crashed'].includes(instance.runtimeState) ||
      instance.activationState === 'enabling' ||
      instance.activationState === 'disabling'
    ) {
      throw new OfficialPluginInstallError(
        'UPDATE_REQUIRES_STOPPED',
        'official plugin must be stopped before updating',
      );
    }

    try {
      return await this.withVerifiedPackage(entry, async (candidate) => {
        try {
          return await this.options.inventory.upgradePackage({
            ...candidate,
            pluginInstanceId,
            expectedLifecycleRevision,
          });
        } catch (error) {
          if (
            error instanceof PluginInventoryError &&
            ['STALE_INSTANCE', 'STALE_LIFECYCLE_REVISION'].includes(error.code)
          ) {
            throw new OfficialPluginInstallError('STALE_REVISION', 'official plugin state changed during update', {
              cause: error,
            });
          }
          throwDataDirectoryConflict(error);
          throw new OfficialPluginInstallError('INVENTORY_REJECTED', 'official package inventory update failed', {
            cause: error,
          });
        }
      });
    } catch (error) {
      await this.recordQuarantine(entry, error);
      throw error;
    }
  }

  /** Verify immutable release bytes and Host compatibility before an enabled instance is stopped. */
  async preflightUpdate(catalogId: string, expectedRelease: OfficialPluginReleaseFence): Promise<void> {
    const entry = await this.catalogEntry(catalogId);
    assertExpectedRelease(entry, expectedRelease);
    try {
      await this.withVerifiedPackage(entry, async () => undefined);
    } catch (error) {
      await this.recordQuarantine(entry, error);
      throw error;
    }
  }

  private async recordQuarantine(entry: OfficialPluginCatalogEntry, error: unknown): Promise<void> {
    if (!this.options.quarantine || !(error instanceof OfficialPluginInstallError)) return;
    const quarantineCodes = new Set<PluginPackageQuarantineFailureCode>([
      'PACKAGE_TOO_LARGE',
      'PACKAGE_DIGEST_MISMATCH',
      'PACKAGE_ID_MISMATCH',
      'PACKAGE_VERSION_MISMATCH',
      'PACKAGE_PRESENTATION_MISMATCH',
      'INVALID_PACKAGE_ARCHIVE',
      'INVALID_PACKAGE_SCHEMA',
    ]);
    const directFailureCode = error.code as PluginPackageQuarantineFailureCode;
    const failureCode = quarantineCodes.has(directFailureCode)
      ? directFailureCode
      : error.code === 'INVENTORY_REJECTED'
        ? quarantineFailureCodeFromInventoryError(error.cause)
        : undefined;
    if (!failureCode) return;
    try {
      await this.options.quarantine.record({
        pluginId: entry.pluginId,
        displayName: entry.presentation?.displayName ?? entry.pluginId,
        availableVersion: entry.version,
        packageDigest: entry.packageDigest,
        source: { kind: 'catalog', catalogId: entry.catalogId, packageName: entry.packageName },
        failureCode,
      });
    } catch (quarantineError) {
      throw new OfficialPluginInstallError(
        'QUARANTINE_UNAVAILABLE',
        'rejected official package could not be recorded in Host quarantine',
        { cause: quarantineError },
      );
    }
  }

  private async catalogEntry(catalogId: string): Promise<OfficialPluginCatalogEntry> {
    const entry = (await this.catalogProvider.snapshot()).entries.find(
      (candidate) => candidate.catalogId === catalogId,
    );
    if (!entry) {
      throw new OfficialPluginInstallError('UNKNOWN_CATALOG_ID', `unknown official plugin ${catalogId}`);
    }
    return entry;
  }

  private async withVerifiedPackage<T>(
    entry: OfficialPluginCatalogEntry,
    accept: (candidate: PackageAdmissionCandidate) => Promise<T>,
    replacing = false,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (entry.distribution === 'bundled' && entry.bundledFormat !== 'archive') {
      return this.withBundledPackage(entry, accept);
    }
    if (entry.distribution === 'bundled' && !registeredBundledArchive(entry)) {
      throw new OfficialPluginInstallError('INVALID_PACKAGE_SCHEMA', 'bundled archive is not registered by the Host');
    }
    const bytes = await this.fetchArchive(entry, signal);
    signal?.throwIfAborted();
    if (bytes.byteLength > MAX_OFFICIAL_PACKAGE_BYTES) {
      throw new OfficialPluginInstallError('PACKAGE_TOO_LARGE', 'official package exceeds the Host size limit');
    }
    verifyPluginPackageDigest(bytes, entry.packageDigest);
    let located: VerifiedPluginPackage;
    try {
      located = await new FilesystemVerifiedPluginPackageLocator(this.packagesRoot, {
        ...(this.options.validateManifest === undefined ? {} : { validateManifest: this.options.validateManifest }),
      }).resolvePackageArchiveBytes(entry.packageDigest, bytes);
    } catch (error) {
      reportPackageArchiveFailure(entry.packageDigest, error);
      throw new OfficialPluginInstallError('INVALID_PACKAGE_ARCHIVE', 'official package archive is invalid', {
        cause: error,
      });
    }
    try {
      if (located.manifest.pluginId !== entry.pluginId) {
        throw new OfficialPluginInstallError('PACKAGE_ID_MISMATCH', 'package manifest identity differs from catalog');
      }
      if (located.manifest.version !== entry.version) {
        throw new OfficialPluginInstallError(
          'PACKAGE_VERSION_MISMATCH',
          'package manifest version differs from catalog',
        );
      }
      if (!officialPluginPresentationMatches(entry, located.manifest)) {
        throw new OfficialPluginInstallError(
          'PACKAGE_PRESENTATION_MISMATCH',
          'package presentation metadata differs from the official catalog',
        );
      }
      const rejection = await readPackageCapabilityRejection(located.manifest, located.rootDir);
      if (rejection) throw new OfficialPluginInstallError('UNSUPPORTED_TRANSPORT', rejection);
      if (
        replacing &&
        entry.distribution === 'registry' &&
        BUNDLED_AGENT_DEFINITIONS.some(
          ({ catalogId, manifest, producer }) =>
            catalogId === entry.catalogId &&
            manifest.pluginId === entry.pluginId &&
            producer.packageName === entry.packageName,
        )
      ) {
        await preflightAgentAdapterActivation(located, {
          pluginId: entry.pluginId,
          version: entry.version,
          packageDigest: entry.packageDigest,
          provenance: { kind: 'catalog', catalogId: entry.catalogId, packageName: entry.packageName },
        }).catch((error) => {
          throw new OfficialPluginInstallError(
            'UNSUPPORTED_TRANSPORT',
            'Agent adapter runtime action preflight failed',
            {
              cause: error,
            },
          );
        });
      }
      const staticProviders = staticContentProviderContributions(located.manifest);
      const declaresStaticProvider =
        located.manifest.contributions?.some((item) => isStaticContentProviderType(item.type)) === true ||
        located.manifest.features.some(
          (feature) => feature.contributions?.some((item) => isStaticContentProviderType(item.type)) === true,
        );
      const desktopWindow = desktopWindowContribution(located.manifest);
      const declaresDesktopWindow =
        located.manifest.contributions?.some((item) => item.type === 'desktop-window') === true ||
        located.manifest.features.some(
          (feature) => feature.contributions?.some((item) => item.type === 'desktop-window') === true,
        );
      if (declaresStaticProvider || declaresDesktopWindow) {
        const admitted = declaresDesktopWindow ? desktopWindow !== undefined : staticProviders.length > 0;
        if (!admitted) {
          throw new OfficialPluginInstallError(
            'UNSUPPORTED_TRANSPORT',
            'content editor package has no supported Host runtime',
          );
        }
        // Static builtin admission still consumes the exact archive and public
        // manifest. Validate renderer bytes now; admission never starts a server.
        await snapshotPluginSurfaceAssets(located, desktopWindow ? [desktopWindow] : staticProviders);
        if (desktopWindow) {
          try {
            await this.options.prepareDesktopComponent?.();
          } catch (error) {
            throw new OfficialPluginInstallError(
              'HOST_COMPONENT_UNAVAILABLE',
              'Host desktop component preparation failed',
              { cause: error },
            );
          }
        }
      }
      const signalSchemas = await readDeclaredSignalSchemas(located.rootDir, located.manifest);
      const agentClientMetadata = await readAgentClientMetadata(located);
      signal?.throwIfAborted();
      await publishPluginPackageArchive(this.packagesRoot, entry.packageDigest, bytes);
      signal?.throwIfAborted();
      return await accept({
        manifest: located.manifest,
        computedPackageDigest: entry.packageDigest,
        expectedPackageDigest: entry.packageDigest,
        packagePluginId: entry.pluginId,
        signalSchemas,
        agentClientMetadata,
        provenance: {
          kind: 'catalog',
          catalogId: entry.catalogId,
          packageName: entry.packageName,
          ...(entry.distribution === 'bundled' ? { dependencyClosure: 'shipped' as const } : {}),
        },
      });
    } finally {
      await located.release();
    }
  }

  private async withBundledPackage<T>(
    entry: OfficialPluginCatalogEntry,
    accept: (candidate: PackageAdmissionCandidate) => Promise<T>,
  ): Promise<T> {
    const manifest = LEGACY_BUNDLED_MANIFESTS.find(
      (candidate) => candidate.pluginId === entry.pluginId && candidate.version === entry.version,
    );
    if (!manifest) {
      throw new OfficialPluginInstallError(
        'INVALID_PACKAGE_SCHEMA',
        'bundled official package is not registered by the Host',
      );
    }
    if (manifest.version !== entry.version || manifest.pluginId !== entry.pluginId) {
      throw new OfficialPluginInstallError(
        'PACKAGE_VERSION_MISMATCH',
        'bundled manifest identity differs from catalog',
      );
    }
    if (manifest.runtime?.transport !== 'builtin') {
      throw new OfficialPluginInstallError('UNSUPPORTED_TRANSPORT', 'bundled package is not a builtin runtime');
    }
    if (bundledManifestDigest(manifest) !== entry.packageDigest) {
      throw new OfficialPluginInstallError('PACKAGE_DIGEST_MISMATCH', 'bundled manifest digest differs from catalog');
    }
    return accept({
      manifest,
      computedPackageDigest: entry.packageDigest,
      expectedPackageDigest: entry.packageDigest,
      packagePluginId: entry.pluginId,
      signalSchemas: {},
      agentClientMetadata: null,
      provenance: { kind: 'catalog', catalogId: entry.catalogId, packageName: entry.packageName },
    });
  }

  private async assertNewerReplacement(entry: OfficialPluginCatalogEntry): Promise<boolean> {
    const snapshot = await this.options.inventory.store.snapshot({
      pluginId: entry.pluginId,
      packageDigests: [entry.packageDigest],
    });
    const known = snapshot.packages.find((record) => record.packageDigest === entry.packageDigest);
    if (known) assertInstalledPackageVersion(entry, known.version);
    const instance = snapshot.instances.find(
      (candidate) => candidate.pluginId === entry.pluginId && candidate.lifecycleState === 'installed',
    );
    if (!instance) return false;
    const installed = snapshot.packages.find((record) => record.packageDigest === instance.packageDigest);
    const comparison = installed ? compareOfficialPluginVersions(entry.version, installed.version) : undefined;
    if (comparison === undefined || comparison <= 0) {
      throw new OfficialPluginInstallError(
        'UPDATE_NOT_NEWER',
        'official catalog release is not newer than the installed package',
      );
    }
    return true;
  }

  private async existingExactInstall(entry: OfficialPluginCatalogEntry) {
    const snapshot = await this.options.inventory.store.snapshot({
      pluginId: entry.pluginId,
      packageDigests: [entry.packageDigest],
    });
    const instance = snapshot.instances.find(
      (candidate) => candidate.pluginId === entry.pluginId && candidate.lifecycleState === 'installed',
    );
    if (!instance || instance.packageDigest !== entry.packageDigest) return undefined;
    const installedPackage = snapshot.packages.find((candidate) => candidate.packageDigest === instance.packageDigest);
    assertInstalledPackageVersion(entry, installedPackage?.version);
    if (installedPackage) requireExecutableManifest(installedPackage);
    return {
      pluginInstanceId: instance.pluginInstanceId,
      packageDigest: instance.packageDigest,
    };
  }
}
