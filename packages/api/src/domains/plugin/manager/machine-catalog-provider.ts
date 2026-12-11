import { isDeepStrictEqual } from 'node:util';
import type { PluginDescription, PluginIconSpec } from '@cat-cafe/shared';
import type { CatalogPluginEntry, CatalogPluginVersion, PluginCatalog } from '@clowder-ai/plugin-contract';
import { createModuleLogger } from '../../../infrastructure/logger.js';
import { isManifestContractSupported, PLUGIN_MANIFEST_CONTRACT_RANGE } from '../host-inventory/contract-policy.js';
import type { OfficialPluginCatalogEntry, OfficialPluginTaxonomy } from '../official-catalog.js';
import { fetchPluginNetworkResource } from '../plugin-network-fetch.js';
import {
  compareOfficialPluginVersions,
  type OfficialPluginCatalogProvider,
  type OfficialPluginCatalogRefreshErrorCode,
  type OfficialPluginCatalogSnapshot,
} from './official-catalog-provider.js';

export const OFFICIAL_PLUGIN_CATALOG_URL =
  'https://raw.githubusercontent.com/zts212653/clowder-ai-plugins/main/catalog/catalog.json';

const log = createModuleLogger('plugin/machine-catalog');

const DEFAULT_CATALOG_TIMEOUT_MS = 5_000;
const DEFAULT_CATALOG_MAX_BYTES = 256 * 1024;
const supportedPlatforms = new Set(['win32', 'darwin', 'linux']);
const categories = new Set(['core', 'workspace', 'connector', 'agent', 'media', 'other']);
const setupLevels = new Set(['zero-config', 'requires-config', 'requires-cli']);

export function isCatalogPlatformList(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= supportedPlatforms.size &&
    new Set(value).size === value.length &&
    value.every((platform) => supportedPlatforms.has(platform))
  );
}

function readTaxonomy(raw: unknown): ReadonlyMap<string, OfficialPluginTaxonomy> {
  const taxonomy = new Map<string, OfficialPluginTaxonomy>();
  if (typeof raw !== 'object' || raw === null) return taxonomy;
  const { schemaVersion, plugins } = raw as { schemaVersion?: unknown; plugins?: unknown };
  if (schemaVersion !== '1' || typeof plugins !== 'object' || plugins === null || Array.isArray(plugins))
    return taxonomy;
  for (const [pluginId, value] of Object.entries(plugins)) {
    if (typeof value !== 'object' || value === null) continue;
    const { category, setupLevel, capabilityTags, platforms, summaryZh } = value as Partial<OfficialPluginTaxonomy>;
    if (
      category === undefined ||
      !categories.has(category) ||
      setupLevel === undefined ||
      !setupLevels.has(setupLevel) ||
      !Array.isArray(capabilityTags) ||
      capabilityTags.length < 1 ||
      capabilityTags.length > 2 ||
      !capabilityTags.every((tag) => typeof tag === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(tag)) ||
      new Set(capabilityTags).size !== capabilityTags.length ||
      !isCatalogPlatformList(platforms) ||
      typeof summaryZh !== 'string' ||
      !summaryZh.trim() ||
      [...summaryZh].length > 28
    )
      continue;
    taxonomy.set(pluginId, { category, setupLevel, capabilityTags, platforms, summaryZh });
  }
  return taxonomy;
}

export interface LoadMachinePluginCatalogOptions {
  readonly fetchFn?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

function assertCatalogUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:') throw new TypeError('Machine plugin catalog URL must use HTTPS');
  if (url.username !== '' || url.password !== '') {
    throw new TypeError('Machine plugin catalog URL must not contain credentials');
  }
  return url;
}

async function readBoundedCatalogJson(response: Response, maxBytes: number): Promise<unknown> {
  const declaredLengthHeader = response.headers.get('content-length');
  if (declaredLengthHeader !== null) {
    const declaredLength = Number(declaredLengthHeader);
    if (!Number.isSafeInteger(declaredLength) || declaredLength < 0 || declaredLength > maxBytes) {
      throw new TypeError('Machine plugin catalog exceeded the size limit');
    }
  }
  if (!response.body) throw new TypeError('Machine plugin catalog response had no body');

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new TypeError('Machine plugin catalog exceeded the size limit');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  try {
    return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
  } catch {
    throw new TypeError('Machine plugin catalog was not valid JSON');
  }
}

/** Fetches canonical discovery data through a fail-closed, bounded transport. */
export async function loadMachinePluginCatalog(
  catalogUrl: string,
  options: LoadMachinePluginCatalogOptions = {},
): Promise<unknown> {
  const url = assertCatalogUrl(catalogUrl);
  const fetchFn = options.fetchFn ?? fetchPluginNetworkResource;
  const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS);
  const response = await fetchFn(url, {
    headers: { accept: 'application/json' },
    redirect: 'error',
    signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
  });
  if (!response.ok) throw new TypeError('Machine plugin catalog request failed');
  const contentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  const canonicalRawGitHubText = url.hostname === 'raw.githubusercontent.com' && contentType === 'text/plain';
  if (contentType !== 'application/json' && !canonicalRawGitHubText) {
    throw new TypeError('Machine plugin catalog response was not JSON');
  }
  return readBoundedCatalogJson(response, options.maxBytes ?? DEFAULT_CATALOG_MAX_BYTES);
}

/**
 * Projection of a catalog after the exact plugin-contract validator accepted it.
 * This boundary deliberately does not validate or duplicate catalog constraints.
 */
export type MachineCatalogValidationResult =
  | { readonly valid: true; readonly catalog: PluginCatalog }
  | { readonly valid: false; readonly errors: readonly unknown[] };

export interface MachineOfficialPluginCatalogOptions {
  readonly loadCatalog: () => Promise<unknown>;
  readonly loadTaxonomy?: () => Promise<unknown>;
  readonly fallbackTaxonomy?: unknown;
  readonly contractOverlay?: { readonly contractVersion: string; readonly load: () => Promise<unknown> };
  /** Exact runtime export from the selected @clowder-ai/plugin-contract artifact. */
  readonly validateCatalog: (value: unknown) => MachineCatalogValidationResult;
  /** Host-shipped packages have no remote archive; installation still uses Host inventory. */
  readonly bundledEntries?: readonly OfficialPluginCatalogEntry[];
  /** Host-approved bundled identities that can advance through the official registry. */
  readonly registryUpgradeIds?: readonly string[];
  readonly now?: () => number;
}

function projectEntry(
  plugin: CatalogPluginEntry,
  requireCompatibleContract: boolean,
): OfficialPluginCatalogEntry | undefined {
  const release = plugin.versions.reduce<CatalogPluginVersion | undefined>((latest, candidate) => {
    if (
      requireCompatibleContract &&
      !isManifestContractSupported(candidate.contractVersion, PLUGIN_MANIFEST_CONTRACT_RANGE)
    ) {
      return latest;
    }
    if (!latest) return candidate;
    const comparison = compareOfficialPluginVersions(candidate.version, latest.version);
    return comparison !== undefined && comparison > 0 ? candidate : latest;
  }, undefined);
  if (!release) return undefined;
  return {
    catalogId: plugin.pluginId,
    pluginId: plugin.pluginId,
    packageName: release.artifact.packageName,
    version: release.version,
    distribution: 'registry',
    archiveUrl: release.artifact.tarballUrl,
    packageDigest: release.artifact.integrity,
    ...(plugin.keywords === undefined ? {} : { keywords: plugin.keywords }),
    presentation: {
      displayName: plugin.name,
      description: plugin.description,
      icon: plugin.icon,
      publisher: plugin.publisher.name,
    },
  };
}

/** Project the newest compatible release from the jointly validated catalog view. */
function selectEntries(catalogs: readonly PluginCatalog[], requireCompatibleContract: boolean) {
  const selected = new Map<string, OfficialPluginCatalogEntry>();
  for (const plugin of catalogs.flatMap((catalog) => catalog.plugins)) {
    const entry = projectEntry(plugin, requireCompatibleContract);
    if (!entry) continue;
    const previous = selected.get(entry.pluginId);
    const comparison = previous ? compareOfficialPluginVersions(entry.version, previous.version) : 1;
    if (previous && !sameReleaseLine(previous, entry, comparison)) return undefined;
    if (comparison === 1) selected.set(entry.pluginId, entry);
  }
  return [...selected.values()];
}

function sameReleaseLine(
  previous: OfficialPluginCatalogEntry,
  entry: OfficialPluginCatalogEntry,
  comparison: ReturnType<typeof compareOfficialPluginVersions>,
): boolean {
  return previous.packageName === entry.packageName && (comparison !== 0 || isDeepStrictEqual(previous, entry));
}

/** Consumes canonical machine catalog truth without turning it into Host authority. */
export class MachineOfficialPluginCatalog implements OfficialPluginCatalogProvider {
  private readonly now: () => number;
  private readonly trustedReleases = new Map<string, OfficialPluginCatalogEntry>();
  private readonly versionsByDigest = new Map<string, string>();
  private readonly fallbackTaxonomy: ReadonlyMap<string, OfficialPluginTaxonomy>;
  private onlineTaxonomy: ReadonlyMap<string, OfficialPluginTaxonomy> = new Map();
  private readonly trustedVersions = new Map<string, CatalogPluginVersion>();
  private lastGoodEntries: readonly OfficialPluginCatalogEntry[] = [];
  private checkedAt: number | null = null;
  private status: OfficialPluginCatalogSnapshot['status'] = 'bootstrap';
  private errorCode: OfficialPluginCatalogSnapshot['errorCode'];
  private inFlight: Promise<OfficialPluginCatalogSnapshot> | undefined;

  constructor(private readonly options: MachineOfficialPluginCatalogOptions) {
    if (options.bundledEntries?.some((entry) => entry.distribution !== 'bundled')) {
      throw new TypeError('Host bundled discovery accepts only bundled package entries');
    }
    this.now = options.now ?? Date.now;
    this.fallbackTaxonomy = readTaxonomy(options.fallbackTaxonomy);
  }

  async snapshot(): Promise<OfficialPluginCatalogSnapshot> {
    const now = this.now();
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.refresh(now)
      .catch((error: unknown) => {
        // Discovery is optional startup work. A transport/framework error that escapes refresh must
        // degrade to the bundled catalog instead of rejecting a startup promise with no owner.
        log.warn(
          { err: error, event: 'machine_catalog_refresh_failed', errorCode: 'CATALOG_FETCH_FAILED' },
          'Machine plugin catalog refresh failed; serving the bundled catalog',
        );
        return this.reject('CATALOG_FETCH_FAILED');
      })
      .finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }

  localSnapshot(): OfficialPluginCatalogSnapshot {
    return this.project();
  }

  private async refresh(checkedAt: number): Promise<OfficialPluginCatalogSnapshot> {
    this.checkedAt = checkedAt;
    const { contractOverlay, loadCatalog, validateCatalog } = this.options;
    // Discovery starts the primary, taxonomy and overlay requests together. Attach the taxonomy
    // recovery synchronously: when taxonomy rejects while the catalog is still pending, a catch
    // handler attached only after `Promise.all` settles would be too late and Node would treat
    // the rejection as uncaught (api-crash-1: ECONNRESET at raw.githubusercontent.com).
    const taxonomyPromise = Promise.resolve()
      .then(this.options.loadTaxonomy)
      .then(readTaxonomy)
      .catch((error: unknown) => {
        log.warn(
          { err: error, event: 'machine_catalog_taxonomy_failed', errorCode: 'CATALOG_FETCH_FAILED' },
          'Machine plugin taxonomy refresh failed; serving the bundled taxonomy',
        );
        return new Map<string, OfficialPluginTaxonomy>();
      });
    let raw: unknown;
    let rawOverlay: unknown;
    try {
      [raw, rawOverlay] = await Promise.all([loadCatalog(), contractOverlay?.load()]);
    } catch (error) {
      log.warn(
        { err: error, event: 'machine_catalog_refresh_failed', errorCode: 'CATALOG_FETCH_FAILED' },
        'Machine plugin catalog refresh failed; serving the bundled catalog',
      );
      this.onlineTaxonomy = await taxonomyPromise;
      return this.reject('CATALOG_FETCH_FAILED');
    }
    this.onlineTaxonomy = await taxonomyPromise;

    let validation: MachineCatalogValidationResult;
    let overlay: MachineCatalogValidationResult | undefined;
    try {
      validation = validateCatalog(raw);
      if (contractOverlay) overlay = validateCatalog(rawOverlay);
    } catch {
      return this.reject('CATALOG_CONTRACT_INVALID');
    }
    if (!validation.valid || (overlay && !overlay.valid)) return this.reject('CATALOG_CONTRACT_INVALID');
    if (
      overlay?.catalog.plugins.some((plugin) =>
        plugin.versions.some((release) => release.contractVersion !== contractOverlay?.contractVersion),
      )
    )
      return this.reject('CATALOG_CONTRACT_INVALID');

    const catalogs = overlay ? [validation.catalog, overlay.catalog] : [validation.catalog];
    const entries = selectEntries(catalogs, contractOverlay !== undefined);
    if (!entries) return this.reject('CATALOG_EQUIVOCATION_REJECTED');
    const emitHistory = contractOverlay && this.stageVersionHistory(catalogs);
    if (contractOverlay && !emitHistory) return this.reject('CATALOG_EQUIVOCATION_REJECTED');
    const error = entries.map((entry) => this.continuityError(entry)).find((error) => error !== undefined);
    if (error) return this.reject(error);

    // Advance release identity and history only after the complete snapshot is accepted.
    emitHistory?.();
    this.lastGoodEntries = structuredClone(entries);
    for (const entry of this.lastGoodEntries) {
      this.trustedReleases.set(entry.pluginId, entry);
      this.versionsByDigest.set(`${entry.pluginId}\0${entry.packageDigest}`, entry.version);
    }
    this.status = 'fresh';
    this.errorCode = undefined;
    return this.project();
  }

  private stageVersionHistory(catalogs: readonly PluginCatalog[]) {
    const versions = new Map<string, CatalogPluginVersion>();
    const digests = new Map<string, string>();
    for (const plugin of catalogs.flatMap((catalog) => catalog.plugins)) {
      for (const release of plugin.versions) {
        const versionKey = `${plugin.pluginId}\0${release.version.split('+', 1)[0]}`;
        const digestKey = `${plugin.pluginId}\0${release.artifact.integrity}`;
        const previous = versions.get(versionKey) ?? this.trustedVersions.get(versionKey);
        const digestVersion = digests.get(digestKey) ?? this.versionsByDigest.get(digestKey);
        if (
          (previous && !isDeepStrictEqual(previous, release)) ||
          (digestVersion !== undefined && digestVersion !== release.version)
        ) {
          return undefined;
        }
        versions.set(versionKey, release);
        digests.set(digestKey, release.version);
      }
    }
    return () => {
      for (const [key, version] of versions) this.trustedVersions.set(key, structuredClone(version));
      for (const [key, version] of digests) this.versionsByDigest.set(key, version);
    };
  }

  private reject(error: OfficialPluginCatalogRefreshErrorCode): OfficialPluginCatalogSnapshot {
    this.status = 'degraded';
    this.errorCode = error;
    return this.project();
  }

  private continuityError(entry: OfficialPluginCatalogEntry): OfficialPluginCatalogRefreshErrorCode | undefined {
    const previous = this.trustedReleases.get(entry.pluginId);
    const comparison = compareOfficialPluginVersions(entry.version, previous?.version ?? entry.version);
    if (comparison === undefined) return 'CATALOG_INVALID_METADATA';
    if (comparison < 0) return 'CATALOG_ROLLBACK_REJECTED';
    if (
      previous &&
      comparison === 0 &&
      (entry.version !== previous.version ||
        entry.packageName !== previous.packageName ||
        entry.archiveUrl !== previous.archiveUrl ||
        entry.packageDigest !== previous.packageDigest ||
        !isDeepStrictEqual(entry.presentation, previous.presentation))
    )
      return 'CATALOG_EQUIVOCATION_REJECTED';
    const seenVersion = this.versionsByDigest.get(`${entry.pluginId}\0${entry.packageDigest}`);
    if (seenVersion !== undefined && seenVersion !== entry.version) return 'CATALOG_EQUIVOCATION_REJECTED';
    return undefined;
  }

  private project(): OfficialPluginCatalogSnapshot {
    const localEntries = this.options.bundledEntries ?? [];
    const localIds = new Set(localEntries.map(({ pluginId }) => pluginId));
    const bundled = localEntries.filter(
      (entry) =>
        !this.options.registryUpgradeIds?.includes(entry.pluginId) ||
        !this.lastGoodEntries.some(
          (release) =>
            release.pluginId === entry.pluginId &&
            release.packageName === entry.packageName &&
            compareOfficialPluginVersions(release.version, entry.version) === 1,
        ),
    );
    const reservedIds = new Set(bundled.map((entry) => entry.pluginId));
    return {
      entries: structuredClone(
        [
          ...bundled.map((entry) => {
            const remote = this.lastGoodEntries.find(
              (release) => release.pluginId === entry.pluginId && release.packageName === entry.packageName,
            );
            return {
              ...entry,
              ...(remote?.keywords === undefined ? {} : { keywords: remote.keywords }),
            };
          }),
          ...this.lastGoodEntries
            .filter((entry) => !reservedIds.has(entry.pluginId))
            .map((entry) => (localIds.has(entry.pluginId) ? { ...entry, bundled: true as const } : entry)),
        ].map((entry) => {
          const taxonomy = this.onlineTaxonomy.get(entry.pluginId) ?? this.fallbackTaxonomy.get(entry.pluginId);
          return taxonomy === undefined ? entry : { ...entry, taxonomy };
        }),
      ),
      status: this.status,
      checkedAt: this.checkedAt,
      ...(this.errorCode === undefined ? {} : { errorCode: this.errorCode }),
    };
  }
}
