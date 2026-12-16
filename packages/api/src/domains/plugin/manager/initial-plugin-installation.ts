import { lstat, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { packageDirectoryName } from '../external-runtime/filesystem-package-locator.js';
import { PLUGIN_HOST_ENTRIES } from '../host-inventory/plugin-host-layout.js';
import type { PluginInventoryStore } from '../host-inventory/ports.js';
import type { PluginInstanceRecord, PluginInventorySnapshot, PluginPackageRecord } from '../host-inventory/types.js';
import { type OfficialPluginCatalogEntry, WITHDRAWN_BUNDLED_DEFAULTS } from '../official-catalog.js';
import type { OfficialPluginPackageInstaller } from '../official-package-installer.js';
import type { DormantPluginRuntimeComposition, PluginManagerRuntimeComposition } from '../runtime-composition.js';
import { saveInitialPluginJournal } from './initial-plugin-journal.js';
import {
  isCatalogPlatformList,
  loadMachinePluginCatalog,
  OFFICIAL_PLUGIN_CATALOG_URL,
} from './machine-catalog-provider.js';
import {
  compareOfficialPluginVersions,
  type OfficialPluginCatalogProvider,
  type OfficialPluginCatalogSnapshot,
} from './official-catalog-provider.js';

/**
 * One startup pool installs and activates every bundled plugin. Six workers keep
 * archive staging (tar/hash), inventory commits and worker handshakes overlapped
 * without saturating small UAT machines; the flag stays bounded and configurable.
 */
const DEFAULT_INITIAL_PLUGIN_CONCURRENCY = 6;

/**
 * Small archives complete in well under a second, so the console-bearing UI
 * bundles that fill the sidebar are started before adapters and heavy archives.
 * The value is a generic size budget, never a plugin identity.
 */
const STARTUP_LIGHT_BUNDLE_BYTES = 512 * 1024;

/**
 * Startup order from package metadata only: console-declaring small bundles
 * (sidebar UI) first, then the caller's priority adapters, then large or native
 * archives in the background. Entries without a declared size keep their
 * catalog order inside their group.
 */
export function orderBundledEntriesForStartup(
  entries: readonly OfficialPluginCatalogEntry[],
  priorityIds?: ReadonlySet<string>,
): readonly OfficialPluginCatalogEntry[] {
  const bySize = (left: OfficialPluginCatalogEntry, right: OfficialPluginCatalogEntry) =>
    (left.sizeBytes ?? Number.MAX_SAFE_INTEGER) - (right.sizeBytes ?? Number.MAX_SAFE_INTEGER) ||
    left.pluginId.localeCompare(right.pluginId);
  const priority = entries.filter((entry) => priorityIds?.has(entry.pluginId));
  const deferred = entries.filter((entry) => !priorityIds?.has(entry.pluginId));
  const lightUi = deferred
    .filter(
      (entry) =>
        entry.hasConsole === true && (entry.sizeBytes ?? Number.MAX_SAFE_INTEGER) <= STARTUP_LIGHT_BUNDLE_BYTES,
    )
    .sort(bySize);
  const heavy = deferred.filter((entry) => !lightUi.includes(entry)).sort(bySize);
  return [...lightUi, ...priority.sort(bySize), ...heavy];
}

/** Run independent plugin steps with a bounded number of in-flight operations. */
async function forEachWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  run: (item: T) => Promise<void>,
): Promise<void> {
  const workers = Math.max(1, Math.min(Math.trunc(concurrency) || 1, items.length));
  let next = 0;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (true) {
        const index = next++;
        if (index >= items.length) return;
        await run(items[index]);
      }
    }),
  );
}

export interface InitialPluginSelection {
  readonly schemaVersion: 1;
  readonly plugins: readonly {
    readonly pluginId: string;
    readonly enabled: boolean;
    readonly platforms?: readonly string[];
  }[];
}
export type InitialPluginFailure =
  | 'catalog-unavailable'
  | 'release-unavailable'
  | 'install-failed'
  | 'activation-failed';

export interface InitialPluginProgress {
  readonly retryIds?: readonly string[];
  useBundledCatalog?(): void;
  planned(pluginIds: readonly string[]): void;
  completed(pluginId: string): void;
  failed(pluginId: string, reason: InitialPluginFailure): void;
}

export interface InitialPluginInstallationOptions {
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
  readonly statePath: string;
  readonly inventory: PluginInventoryStore;
  readonly catalog: OfficialPluginCatalogProvider;
  readonly installer: Pick<OfficialPluginPackageInstaller, 'installFromSnapshot'>;
  readonly loadSelection: () => Promise<unknown>;
  readonly progress?: InitialPluginProgress;
  readonly bundledDefaults?: readonly OfficialPluginCatalogEntry[];
  readonly withdrawnDefaults?: ReadonlyMap<string, string>;
  readonly retireDefault?: (instanceId: string, revision: number) => Promise<unknown>;
  readonly priorityBundledIds?: ReadonlySet<string>;
  readonly onPriorityBundledSettled?: (outcome: 'ready' | 'failed') => void;
  /** Bounded parallelism for independent priority bundled installs/activations. */
  readonly priorityConcurrency?: number;
  /** Remote defaults that a bundled variant already supersedes are never installed. */
  readonly isSupersededBundledPlugin?: (pluginId: string) => boolean;
  /** Per-plugin terminal signal used internally to settle the priority barrier early. */
  readonly onEntrySettled?: (pluginId: string, ok: boolean) => void;
  readonly bundledLocalArchiveMigrations?: ReadonlySet<string>;
  readonly replaceBundledLocalArchive?: (
    entry: OfficialPluginCatalogEntry,
    inventory: PluginInventorySnapshot,
  ) => Promise<void>;
  /** Digest-addressed package root used to prove an explicitly absent bundled archive. */
  readonly packagesRoot?: string;
  /** Rebuilds an absent digest-addressed archive from the Host-registered bundled source. */
  readonly restoreBundledArchive?: (entry: OfficialPluginCatalogEntry) => Promise<void>;
  /** Host quarantine authority: quarantined plugins are never repaired automatically. */
  readonly isQuarantined?: (pluginId: string) => Promise<boolean>;
  readonly reconcile?: (pluginId: string, instanceId: string) => Promise<void>;
  readonly activate: (
    pluginId: string,
    instanceId: string,
    expectedRevision: number,
    catalogSnapshot: OfficialPluginCatalogSnapshot,
  ) => Promise<void>;
  readonly onFailure: (pluginId: string, error: unknown) => void;
}

interface InitialPluginRecord {
  pluginId: string;
  catalogId: string;
  version: string;
  packageDigest: string;
  enabled: boolean;
  done: boolean;
  prepared?: boolean;
  instanceId?: string;
  revision?: number;
}
interface Journal {
  schemaVersion: 1;
  plugins: InitialPluginRecord[];
}
interface InitialPluginPlan {
  readonly journal: Journal;
  readonly records: readonly InitialPluginRecord[];
  readonly catalogSnapshot: OfficialPluginCatalogSnapshot;
}

/** Only read-only waits may be abandoned; writes keep their receipt before shutdown drains them. */
async function initialRead<T>(read: () => Promise<T>, signal?: AbortSignal) {
  if (!signal) return read();
  signal.throwIfAborted();
  let onAbort = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([read(), aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** Discovery can wait for startup without delaying listening or cancelling installation. */
export function createInitialPluginWaiter(installation: Promise<'ready' | 'failed'>, timeoutMs = 15_000) {
  let settled: 'ready' | 'failed' | undefined;
  const result = installation.then(
    (state) => (settled = state),
    () => (settled = 'failed' as const),
  );
  return (signal: AbortSignal) => {
    if (signal.aborted) return 'starting' as const;
    if (settled) return settled;
    return initialRead(() => result, AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])).catch(
      () => 'starting' as const,
    );
  };
}

export function parseInitialPluginSelection(value: unknown): InitialPluginSelection {
  const v = value as InitialPluginSelection | null;
  if (!v || v.schemaVersion !== 1 || !Array.isArray(v.plugins) || v.plugins.length > 64)
    throw new Error('Invalid initial plugin selection');
  const ids = new Set<string>();
  for (const item of v.plugins) {
    if (
      !item ||
      typeof item.pluginId !== 'string' ||
      !item.pluginId ||
      typeof item.enabled !== 'boolean' ||
      (item.platforms !== undefined && !isCatalogPlatformList(item.platforms)) ||
      ids.has(item.pluginId)
    )
      throw new Error('Invalid or duplicate initial plugin selection');
    ids.add(item.pluginId);
  }
  return v;
}
async function loadJournal(statePath: string): Promise<Journal | undefined> {
  let raw: string;
  try {
    raw = await readFile(statePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const journal = JSON.parse(raw) as Journal;
  parseInitialPluginSelection(journal);
  for (const p of journal.plugins) {
    if (
      typeof p.catalogId !== 'string' ||
      typeof p.version !== 'string' ||
      typeof p.packageDigest !== 'string' ||
      typeof p.done !== 'boolean'
    )
      throw new Error('Invalid initial plugin journal');
    if (p.instanceId !== undefined && (typeof p.instanceId !== 'string' || !Number.isInteger(p.revision)))
      throw new Error('Invalid initial plugin instance');
  }
  return journal;
}
function saveJournal(statePath: string, journal: Journal): Promise<void> {
  return saveInitialPluginJournal(statePath, journal);
}
async function prepareRemote(
  options: InitialPluginInstallationOptions,
  journal: Journal,
  bundledIds: ReadonlySet<string>,
): Promise<InitialPluginPlan | undefined> {
  // Only the remote discovery reads are optional. Never mask invalid local receipts,
  // installation failures, owner changes or a shutdown.
  const selection = await initialRead(options.loadSelection, options.signal).then(
    parseInitialPluginSelection,
    (error: unknown) => {
      options.signal?.throwIfAborted();
      if (!bundledIds.size) throw error;
      options.progress?.useBundledCatalog?.();
      return undefined;
    },
  );
  if (!selection) return;
  const platform = options.platform ?? process.platform;
  const candidates: { row: InitialPluginSelection['plugins'][number]; record: InitialPluginRecord | undefined }[] = [];
  for (const row of selection.plugins) {
    if (bundledIds.has(row.pluginId) || (row.platforms && !row.platforms.includes(platform))) continue;
    // A bundled variant (for example the intern feedback package) supersedes its
    // remote sibling; a stale remote default must never be installed beside it.
    if (options.isSupersededBundledPlugin?.(row.pluginId)) continue;
    const record = journal.plugins.find((p) => p.pluginId === row.pluginId);
    if (record?.done || (!record && (await options.inventory.read.instances.list(row.pluginId)).length)) continue;
    candidates.push({ row, record });
  }
  if (!candidates.length) return;
  const catalog = await initialRead(() => options.catalog.snapshot(), options.signal)
    .then((snapshot) => {
      if (snapshot.status !== 'fresh') throw new Error('Initial installation requires a current catalog');
      return snapshot;
    })
    .catch((error: unknown) => {
      options.signal?.throwIfAborted();
      if (bundledIds.size) {
        options.progress?.useBundledCatalog?.();
        return undefined;
      }
      for (const { row } of candidates) options.progress?.failed(row.pluginId, 'catalog-unavailable');
      throw error;
    });

  if (!catalog) return;
  options.progress?.planned(candidates.map(({ row }) => row.pluginId));
  const records = [];
  for (const { row, record } of candidates) {
    const entry = catalog.entries.find((candidate) => candidate.pluginId === row.pluginId);
    if (!entry) {
      options.progress?.failed(row.pluginId, 'release-unavailable');
      options.onFailure(row.pluginId, new Error('Initial plugin is absent from the current catalog'));
      continue;
    }
    const release = { catalogId: entry.catalogId, version: entry.version, packageDigest: entry.packageDigest };
    if (record) {
      // A receipt that already admitted an instance stays bound to that exact instance and revision.
      if (!record.instanceId) Object.assign(record, release);
      records.push(record);
    } else {
      const pending = { ...release, pluginId: row.pluginId, enabled: row.enabled, done: false };
      journal.plugins.push(pending);
      records.push(pending);
    }
  }
  options.signal?.throwIfAborted();
  if (records.length) await saveJournal(options.statePath, journal);
  const plan = { journal, records, catalogSnapshot: catalog };
  await installPending(options, plan);
  return plan;
}

async function prepareInstance(
  options: InitialPluginInstallationOptions,
  journal: Journal,
  p: InitialPluginRecord,
  catalogSnapshot: OfficialPluginCatalogSnapshot,
): Promise<void> {
  options.signal?.throwIfAborted();
  if (!p.instanceId) {
    const history = await options.inventory.read.instances.list(p.pluginId);
    // A user install/uninstall (or admission interrupted before its receipt was saved) wins.
    if (history.length) {
      options.signal?.throwIfAborted();
      p.done = true;
      await saveJournal(options.statePath, journal);
      return;
    }
    options.signal?.throwIfAborted();
    const installed = await options.installer.installFromSnapshot(
      catalogSnapshot,
      p.catalogId,
      { version: p.version, packageDigest: p.packageDigest },
      undefined,
      options.signal,
    );
    const instance = await options.inventory.read.instances.get(installed.pluginInstanceId);
    if (!instance) throw new Error('Initial installed instance disappeared');
    p.instanceId = instance.pluginInstanceId;
    p.revision = instance.lifecycleRevision;
    // Keep the receipt even if configuration fails; retry setup without a second admission.
    await saveJournal(options.statePath, journal);
  }
  const before = await options.inventory.read.instances.get(p.instanceId);
  options.signal?.throwIfAborted();
  if (before?.lifecycleState !== 'installed' || before.lifecycleRevision !== p.revision) {
    p.done = true;
  } else {
    await options.reconcile?.(p.pluginId, p.instanceId);
    const after = await options.inventory.read.instances.get(p.instanceId);
    // Reconciliation may change only readiness/revision. A concurrent owner change wins.
    if (
      !after ||
      after.lifecycleState !== before.lifecycleState ||
      after.activationState !== before.activationState ||
      after.runtimeState !== before.runtimeState ||
      after.packageDigest !== before.packageDigest ||
      after.lifecycleRevision !== before.lifecycleRevision + (after.configReadiness === before.configReadiness ? 0 : 1)
    ) {
      p.done = true;
    } else {
      p.revision = after.lifecycleRevision;
      p.prepared = true;
      p.done = !p.enabled;
    }
  }
  await saveJournal(options.statePath, journal);
}
async function installPending(options: InitialPluginInstallationOptions, plan: InitialPluginPlan): Promise<boolean> {
  const { journal, catalogSnapshot, records } = plan;
  const pending = records.filter((p) => !p.done && !p.prepared);
  if (!pending.length) return false;
  let hadFailure = false;
  await forEachWithConcurrency(
    pending,
    options.priorityConcurrency ?? DEFAULT_INITIAL_PLUGIN_CONCURRENCY,
    async (p) => {
      try {
        await prepareInstance(options, journal, p, catalogSnapshot);
        if (p.done) options.progress?.completed(p.pluginId);
      } catch (error) {
        if (options.signal?.aborted) return;
        hadFailure = true;
        options.progress?.failed(p.pluginId, 'install-failed');
        options.onFailure(p.pluginId, error);
      }
    },
  );
  options.signal?.throwIfAborted();
  return hadFailure;
}

async function activateInstalled(options: InitialPluginInstallationOptions, plan: InitialPluginPlan): Promise<boolean> {
  options.signal?.throwIfAborted();
  const { journal, records, catalogSnapshot } = plan;
  const activatable = records.filter(
    (p) => !p.done && p.prepared && p.instanceId !== undefined && p.revision !== undefined,
  );
  if (!activatable.length) return false;
  let hadFailure = false;
  await forEachWithConcurrency(
    activatable,
    options.priorityConcurrency ?? DEFAULT_INITIAL_PLUGIN_CONCURRENCY,
    async (p) => {
      const instanceId = p.instanceId;
      const revision = p.revision;
      if (instanceId === undefined || revision === undefined) return;
      try {
        const instance = await options.inventory.read.instances.get(instanceId);
        options.signal?.throwIfAborted();
        // Any user/lifecycle change wins over the initial default, including uninstall.
        if (instance?.lifecycleState === 'installed' && instance.lifecycleRevision === revision)
          await options.activate(p.pluginId, instanceId, revision, catalogSnapshot);
        p.done = true;
        await saveJournal(options.statePath, journal);
        options.progress?.completed(p.pluginId);
      } catch (error) {
        if (options.signal?.aborted) return;
        hadFailure = true;
        options.progress?.failed(p.pluginId, 'activation-failed');
        options.onFailure(p.pluginId, error);
      }
    },
  );
  options.signal?.throwIfAborted();
  return hadFailure;
}
export function isBundledArchivePromotion(
  entry: OfficialPluginCatalogEntry | undefined,
  installed: PluginPackageRecord | undefined,
) {
  if (entry?.distribution !== 'bundled' || entry.pluginId !== installed?.pluginId) return false;
  const source = installed.provenance;
  return (
    source?.packageName === entry.packageName &&
    (source.kind === 'local-archive' || (source.kind === 'catalog' && source.catalogId === entry.catalogId)) &&
    (compareOfficialPluginVersions(entry.version, installed.version) ?? 0) > 0
  );
}

function isMissingPath(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/** Only an absent digest directory is explicit entity loss; replaced bytes are never overwritten. */
async function bundledArchiveRootMissing(packagesRoot: string, packageDigest: string): Promise<boolean> {
  try {
    await lstat(resolve(packagesRoot, packageDirectoryName(packageDigest)));
    return false;
  } catch (error) {
    return isMissingPath(error);
  }
}

/**
 * A completed receipt is not permission to skip a missing installation forever. Repair
 * only the receipt's exact current bundled release, and only when the owner still wants
 * it enabled, no later install/uninstall tombstone exists, quarantine is clear, and the
 * Host can re-admit the same verified archive. Everything else stays owner state.
 */
async function reconcileCompletedBundledReceipt(
  options: InitialPluginInstallationOptions,
  journal: Journal,
  entry: OfficialPluginCatalogEntry,
  record: InitialPluginRecord,
  promotion: PluginInventorySnapshot | undefined,
): Promise<'ok' | 'failed'> {
  if (!record.done || promotion) return 'ok';
  if (
    entry.distribution !== 'bundled' ||
    entry.bundledFormat !== 'archive' ||
    !record.enabled ||
    record.version !== entry.version ||
    record.packageDigest !== entry.packageDigest
  )
    return 'ok';
  if (options.isQuarantined) {
    // Quarantine is Host authority; an unreadable answer never authorizes a repair.
    const quarantined = await options.isQuarantined(entry.pluginId).catch(() => true);
    if (quarantined) return 'ok';
  }

  let instance: PluginInstanceRecord | undefined;
  if (record.instanceId) {
    try {
      instance = await options.inventory.read.instances.get(record.instanceId);
    } catch {
      // A failed read is not evidence of absence; ambiguity never authorizes a repair.
      return 'ok';
    }
  }
  if (instance) {
    // Only a currently enabled installation is repaired. Disabled, retired, upgraded
    // or otherwise owner-changed instances keep their state.
    if (
      instance.lifecycleState !== 'installed' ||
      instance.activationState !== 'enabled' ||
      instance.packageDigest !== record.packageDigest
    )
      return 'ok';
    if (!options.packagesRoot || !options.restoreBundledArchive) return 'ok';
    if (!(await bundledArchiveRootMissing(options.packagesRoot, record.packageDigest))) return 'ok';
    options.signal?.throwIfAborted();
    try {
      await options.restoreBundledArchive(entry);
      options.signal?.throwIfAborted();
    } catch (error) {
      options.signal?.throwIfAborted();
      options.progress?.failed(entry.pluginId, 'install-failed');
      options.onFailure(entry.pluginId, error);
      return 'failed';
    }
    return 'ok';
  }
  // A receipt without an owned instance was closed by an owner install; never invent one.
  if (!record.instanceId) return 'ok';
  // Any other instance, including a retired uninstall tombstone or a newer upgrade, wins.
  let remaining: readonly PluginInstanceRecord[];
  try {
    remaining = await options.inventory.read.instances.list(entry.pluginId);
  } catch {
    // Silence here keeps a broken inventory from turning a read into an install.
    return 'ok';
  }
  if (remaining.length) return 'ok';

  record.done = false;
  record.prepared = false;
  record.instanceId = undefined;
  record.revision = undefined;
  options.progress?.planned([entry.pluginId]);
  await saveJournal(options.statePath, journal);
  return 'ok';
}

async function prepareWithBundledDefaults(
  options: InitialPluginInstallationOptions,
  journal: Journal,
  entries: readonly OfficialPluginCatalogEntry[],
  promotions: ReadonlyMap<string, PluginInventorySnapshot>,
  activateAsPrepared = false,
) {
  let migrationFailed = false;
  let healFailed = false;
  const entryIds = new Set(entries.map(({ pluginId }) => pluginId));
  const newDefaults = new Set<string>();
  const concurrency = options.priorityConcurrency ?? DEFAULT_INITIAL_PLUGIN_CONCURRENCY;
  await forEachWithConcurrency(entries, concurrency, async (entry) => {
    options.signal?.throwIfAborted();
    const promotion = promotions.get(entry.pluginId);
    if (promotion && options.replaceBundledLocalArchive) {
      await options.replaceBundledLocalArchive(entry, promotion).catch((error: unknown) => {
        options.signal?.throwIfAborted();
        migrationFailed = true;
        // A previous install must not complete a failed migration or erase its retry receipt.
        entryIds.delete(entry.pluginId);
        options.progress?.failed(entry.pluginId, 'install-failed');
        options.onEntrySettled?.(entry.pluginId, false);
        options.onFailure(entry.pluginId, error);
      });
    }
    if (!entryIds.has(entry.pluginId)) return;
    const pending = journal.plugins.find((p) => p.pluginId === entry.pluginId);
    if (pending && (await reconcileCompletedBundledReceipt(options, journal, entry, pending, promotion)) === 'failed') {
      healFailed = true;
      options.onEntrySettled?.(entry.pluginId, false);
      return;
    }
    if (!pending && !(await options.inventory.read.instances.list(entry.pluginId)).length) {
      newDefaults.add(entry.pluginId);
    } else if (!pending || (pending.done && promotion)) {
      // An existing owner install or uninstall takes precedence over the bundled default.
      options.progress?.completed(entry.pluginId);
      options.onEntrySettled?.(entry.pluginId, true);
    } else if (!pending.done && !pending.instanceId && pending.packageDigest !== entry.packageDigest) {
      // No install receipt exists. The previous packaged bytes are no longer available for first install.
      pending.catalogId = entry.catalogId;
      pending.version = entry.version;
      pending.packageDigest = entry.packageDigest;
    }
  });
  options.signal?.throwIfAborted();
  // Preserve catalog order regardless of the completion order of independent upgrades.
  for (const entry of entries) {
    if (!newDefaults.has(entry.pluginId)) continue;
    journal.plugins.push({
      pluginId: entry.pluginId,
      catalogId: entry.catalogId,
      version: entry.version,
      packageDigest: entry.packageDigest,
      // Bundled metadata decides the first-install intent; disabled defaults are
      // installed for one-click enablement but never activated automatically.
      enabled: entry.defaultEnabled !== false,
      done: false,
    });
  }
  await saveJournal(options.statePath, journal);
  const bundled: InitialPluginPlan = {
    journal,
    records: journal.plugins.filter((p) => entryIds.has(p.pluginId)),
    catalogSnapshot: { entries, status: 'fresh', checkedAt: null },
  };
  if (activateAsPrepared) {
    let failed = migrationFailed || healFailed;
    await forEachWithConcurrency(
      bundled.records.filter((record) => !record.done),
      concurrency,
      async (record) => {
        const individual = { ...bundled, records: [record] };
        const recordFailed =
          (await installPending(options, individual)) || (await activateInstalled(options, individual));
        if (recordFailed) failed = true;
        options.onEntrySettled?.(record.pluginId, !recordFailed);
      },
    );
    return { plan: bundled, failed };
  }
  const installFailed = await installPending(options, bundled);
  return { plan: bundled, failed: migrationFailed || healFailed || installFailed };
}

/** Installation uses the current selection and activates only after the caller permits it. */
export async function prepareInitialPluginInstallation(options: InitialPluginInstallationOptions) {
  options.signal?.throwIfAborted();
  const journal = (await loadJournal(options.statePath)) ?? { schemaVersion: 1, plugins: [] };
  const entries = options.bundledDefaults ?? [];
  const bundledIds = new Set(entries.map(({ pluginId }) => pluginId));
  if (!entries.length) {
    options.onPriorityBundledSettled?.('ready');
    const remote = await prepareRemote(options, journal, bundledIds);
    return {
      activate: async () => {
        if (remote) await activateInstalled(options, remote);
      },
    };
  }
  // A withdrawal applies only to the original automatic admission. A later
  // installation has a different instance, and an in-place upgrade a different digest.
  if (options.withdrawnDefaults && options.retireDefault) {
    for (const record of journal.plugins) {
      const { pluginId, instanceId } = record;
      if (!instanceId || record.catalogId !== pluginId || bundledIds.has(pluginId)) continue;
      if (options.withdrawnDefaults.get(pluginId) !== record.version) continue;
      const instance = await options.inventory.read.instances.get(instanceId);
      if (instance?.lifecycleState !== 'installed' || instance.pluginId !== pluginId) continue;
      if (instance.packageDigest !== record.packageDigest) continue;
      options.signal?.throwIfAborted();
      await options.retireDefault(instanceId, instance.lifecycleRevision);
      record.done = true;
    }
  }
  // Owner reads can start as soon as the priority adapters settle, before the other
  // archives have been inspected. Register their individual waits before that handoff.
  const completed = new Set(journal.plugins.filter(({ done }) => done).map(({ pluginId }) => pluginId));
  options.progress?.planned([...bundledIds].filter((pluginId) => !completed.has(pluginId)));
  // A completed first-install receipt does not resume an old package selected for upgrade.
  const promotions = new Map<string, PluginInventorySnapshot>();
  const concurrency = options.priorityConcurrency ?? DEFAULT_INITIAL_PLUGIN_CONCURRENCY;
  await forEachWithConcurrency(entries, concurrency, async (entry) => {
    options.signal?.throwIfAborted();
    if (entry.distribution !== 'bundled') throw new Error('Initial distribution defaults require bundled archives');
    if (!options.bundledLocalArchiveMigrations?.has(entry.pluginId) || !options.replaceBundledLocalArchive) return;
    const inventory = await options.inventory.snapshot({ pluginId: entry.pluginId, currentOnly: true });
    const current = inventory.instances.find((instance) => instance.lifecycleState === 'installed');
    const installed = inventory.packages.find((record) => record.packageDigest === current?.packageDigest);
    if (!isBundledArchivePromotion(entry, installed)) return;
    promotions.set(entry.pluginId, inventory);
    if (completed.has(entry.pluginId)) options.progress?.planned([entry.pluginId]);
  });
  const prioritySet = options.priorityBundledIds?.size ? options.priorityBundledIds : undefined;
  const priorityEntries = prioritySet ? entries.filter((entry) => prioritySet.has(entry.pluginId)) : entries;
  // One startup pool: light console UI bundles start first so the sidebar fills in
  // seconds, then the caller's priority adapters, then large archives continue in
  // the background. The priority barrier still settles when its own adapters do,
  // never when the whole pool finishes.
  const orderedEntries = orderBundledEntriesForStartup(entries, prioritySet);
  const prepared = prioritySet ? undefined : await prepareWithBundledDefaults(options, journal, entries, promotions);
  return {
    async activate() {
      if (prepared) {
        const activationFailed = await activateInstalled(options, prepared.plan);
        options.onPriorityBundledSettled?.(prepared.failed || activationFailed ? 'failed' : 'ready');
        if (prepared.failed || activationFailed) return;
        if (options.progress?.retryIds?.some((id) => bundledIds.has(id))) return;
        const remote = await prepareRemote(options, journal, bundledIds);
        if (remote) await activateInstalled(options, remote);
        return;
      }
      let priorityFailed = false;
      let priorityOutcome: 'ready' | 'failed' | undefined;
      const priorityRemaining = new Set(priorityEntries.map(({ pluginId }) => pluginId));
      const priorityWave = orderedEntries.filter(
        (entry) =>
          prioritySet?.has(entry.pluginId) ||
          (entry.hasConsole === true && (entry.sizeBytes ?? Number.MAX_SAFE_INTEGER) <= STARTUP_LIGHT_BUNDLE_BYTES),
      );
      const deferredWave = orderedEntries.filter((entry) => !priorityWave.includes(entry));
      const settlePriority = (failed: boolean) => {
        if (priorityOutcome !== undefined) return;
        priorityOutcome = failed ? 'failed' : 'ready';
        options.onPriorityBundledSettled?.(priorityOutcome);
      };
      const preparedWave = await prepareWithBundledDefaults(
        {
          ...options,
          onEntrySettled: (pluginId, ok) => {
            options.onEntrySettled?.(pluginId, ok);
            if (!priorityRemaining.delete(pluginId)) return;
            if (!ok) priorityFailed = true;
            if (!priorityRemaining.size) settlePriority(priorityFailed);
          },
        },
        journal,
        priorityWave,
        promotions,
        true,
      );
      settlePriority(preparedWave.failed);
      const merged = await prepareWithBundledDefaults(options, journal, deferredWave, promotions, true);
      if (preparedWave.failed || merged.failed) return;
      // A local repair reuses the journal and must not depend on the optional remote catalog.
      if (options.progress?.retryIds?.some((id) => bundledIds.has(id))) return;
      const remote = await prepareRemote(options, journal, bundledIds);
      if (remote) await activateInstalled(options, remote);
    },
  };
}

/** The same Manager installation/configuration/lifecycle used by explicit owner operations. */
export async function prepareHostInitialPlugins(options: {
  readonly hostListening: Promise<void>;
  readonly signal: AbortSignal;
  readonly runtime: DormantPluginRuntimeComposition;
  readonly managerRuntime: PluginManagerRuntimeComposition;
  readonly catalog: OfficialPluginCatalogProvider;
  readonly loadSelection?: () => Promise<unknown>;
  readonly bundledDefaults?: readonly OfficialPluginCatalogEntry[];
  readonly priorityBundledIds?: ReadonlySet<string>;
  readonly onPriorityBundledSettled?: (outcome: 'ready' | 'failed') => void;
  /** Bounded parallelism for independent priority bundled installs/activations. */
  readonly priorityConcurrency?: number;
  readonly isSupersededBundledPlugin?: (pluginId: string) => boolean;
  readonly bundledLocalArchiveMigrations?: ReadonlySet<string>;
  readonly progress?: InitialPluginProgress;
  readonly onFailure: InitialPluginInstallationOptions['onFailure'];
}) {
  await initialRead(() => options.hostListening, options.signal);
  const { runtime, managerRuntime } = options;
  return prepareInitialPluginInstallation({
    signal: options.signal,
    statePath: join(dirname(runtime.paths.inventorySnapshotPath), PLUGIN_HOST_ENTRIES.initialInstallation),
    inventory: runtime.inventoryStore,
    catalog: options.catalog,
    installer: managerRuntime.officialInstaller,
    progress: options.progress,
    bundledDefaults: options.bundledDefaults,
    withdrawnDefaults: WITHDRAWN_BUNDLED_DEFAULTS,
    retireDefault: (instanceId, revision) => runtime.lifecycle.uninstall(instanceId, revision),
    priorityBundledIds: options.priorityBundledIds,
    onPriorityBundledSettled: options.onPriorityBundledSettled,
    priorityConcurrency: options.priorityConcurrency,
    isSupersededBundledPlugin: options.isSupersededBundledPlugin,
    bundledLocalArchiveMigrations: options.bundledLocalArchiveMigrations,
    replaceBundledLocalArchive: async (entry, inventory) => {
      await managerRuntime.officialInstaller.installFromSnapshot(
        { entries: [entry], status: 'fresh', checkedAt: null },
        entry.catalogId,
        { version: entry.version, packageDigest: entry.packageDigest },
        (candidate) => managerRuntime.localAdmission.admitVerifiedCatalogCandidate(inventory, candidate),
        options.signal,
      );
    },
    packagesRoot: runtime.paths.packagesRoot,
    // Re-publish only the Host-registered bundled bytes. Digest verification stays
    // in the existing source and archive helpers; no catalog download is introduced.
    restoreBundledArchive: async (entry) => {
      const [{ fetchOfficialPackageArchive }, { publishPluginPackageArchive }] = await Promise.all([
        import('../bundled-package-source.js'),
        import('../official-package-archive.js'),
      ]);
      const bytes = await fetchOfficialPackageArchive(entry);
      await publishPluginPackageArchive(runtime.paths.packagesRoot, entry.packageDigest, bytes);
    },
    isQuarantined: async (pluginId) =>
      (await managerRuntime.quarantines.list()).some((record) => record.pluginId === pluginId),
    loadSelection:
      options.loadSelection ??
      (() =>
        loadMachinePluginCatalog(new URL('initial-plugins.json', OFFICIAL_PLUGIN_CATALOG_URL).href, {
          signal: options.signal,
        })),
    reconcile: (pluginId, instanceId) => managerRuntime.configuration.reconcile(pluginId, instanceId),
    activate: async (pluginId, instanceId, expectedRevision, catalogSnapshot) => {
      const instance = await runtime.inventoryStore.read.instances.get(instanceId);
      // Configuration requiring user input remains visible and disabled in Settings.
      if (instance?.configReadiness !== 'ready') return;
      const managerCatalogSnapshot = managerRuntime.officialCatalog.projectSnapshot(catalogSnapshot);
      await managerRuntime.manager.setEnabledFromCatalogSnapshot(managerCatalogSnapshot, pluginId, {
        enabled: true,
        expectedRevision,
      });
    },
    onFailure: options.onFailure,
  });
}
