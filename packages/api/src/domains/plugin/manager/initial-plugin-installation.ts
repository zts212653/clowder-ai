import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { AGENT_ACCESS_PLUGIN_ID } from '@clowder-ai/agent-contract';
import { PLUGIN_HOST_ENTRIES } from '../host-inventory/plugin-host-layout.js';
import type { PluginInventoryStore } from '../host-inventory/ports.js';
import type { PluginInventorySnapshot, PluginPackageRecord } from '../host-inventory/types.js';
import { MEMORY_PACKAGE_NAME, MEMORY_PLUGIN_ID } from '../host-surface/memory/memory-plugin-host.js';
import type { OfficialPluginCatalogEntry } from '../official-catalog.js';
import type { OfficialPluginPackageInstaller } from '../official-package-installer.js';
import type { DormantPluginRuntimeComposition, PluginManagerRuntimeComposition } from '../runtime-composition.js';
import { loadMachinePluginCatalog, OFFICIAL_PLUGIN_CATALOG_URL } from './machine-catalog-provider.js';
import {
  compareOfficialPluginVersions,
  type OfficialPluginCatalogProvider,
  type OfficialPluginCatalogSnapshot,
} from './official-catalog-provider.js';

export interface InitialPluginSelection {
  readonly schemaVersion: 1;
  readonly plugins: readonly { readonly pluginId: string; readonly enabled: boolean }[];
}
export interface InitialPluginInstallationOptions {
  readonly signal?: AbortSignal;
  readonly statePath: string;
  readonly inventory: PluginInventoryStore;
  readonly catalog: OfficialPluginCatalogProvider;
  readonly installer: Pick<OfficialPluginPackageInstaller, 'install' | 'installFromSnapshot'>;
  readonly loadSelection: () => Promise<unknown>;
  readonly includeMemoryProvider?: boolean;
  readonly bundledDefaults?: readonly OfficialPluginCatalogEntry[];
  readonly bundledLocalArchiveMigrations?: ReadonlySet<string>;
  readonly replaceBundledLocalArchive?: (
    entry: OfficialPluginCatalogEntry,
    inventory: PluginInventorySnapshot,
  ) => Promise<void>;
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
  remoteSelectionPending?: true;
}
interface InitialPluginPlan {
  readonly journal: Journal;
  readonly records?: readonly InitialPluginRecord[];
  readonly catalogSnapshot?: OfficialPluginCatalogSnapshot;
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
async function saveJournal(statePath: string, journal: Journal): Promise<void> {
  await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(statePath), '.initial-plugin-installation.tmp');
  await writeFile(temporary, `${JSON.stringify(journal)}\n`, { mode: 0o600 });
  await rename(temporary, statePath);
}
async function readRemoteSelection(options: InitialPluginInstallationOptions, bundledIds?: ReadonlySet<string>) {
  const selection = parseInitialPluginSelection(await initialRead(options.loadSelection, options.signal));
  const catalog = await initialRead(() => options.catalog.snapshot(), options.signal);
  if (catalog.status !== 'fresh') throw new Error('Initial installation requires a current catalog');
  const plugins = selection.plugins
    .filter((p) => p.pluginId !== AGENT_ACCESS_PLUGIN_ID && !bundledIds?.has(p.pluginId))
    .map((p) => {
      const e = catalog.entries.find((e) => e.pluginId === p.pluginId);
      if (!e) throw new Error(`Initial plugin is absent from catalog: ${p.pluginId}`);
      return {
        pluginId: p.pluginId,
        enabled: p.enabled,
        catalogId: e.catalogId,
        version: e.version,
        packageDigest: e.packageDigest,
        done: false,
      };
    });
  return { plugins, catalog };
}
async function begin(options: InitialPluginInstallationOptions): Promise<InitialPluginPlan> {
  options.signal?.throwIfAborted();
  const existing = await loadJournal(options.statePath);
  // Includes uninstall tombstones and unreferenced packages without loading them.
  if (existing || (await options.inventory.hasRecords())) {
    options.signal?.throwIfAborted();
    const journal: Journal = existing ?? { schemaVersion: 1, plugins: [] };
    const catalog = await appendMemoryDefault(options, journal);
    if (!existing || catalog) await saveJournal(options.statePath, journal);
    return { journal, catalogSnapshot: catalog };
  }
  const { plugins, catalog } = await readRemoteSelection(options);
  const journal: Journal = { schemaVersion: 1, plugins };
  await appendMemoryDefault(options, journal, catalog);
  options.signal?.throwIfAborted();
  await saveJournal(options.statePath, journal);
  return { journal, catalogSnapshot: catalog };
}

/** The first compatibility cut also reaches Hosts with older selection journals. */
async function appendMemoryDefault(
  options: InitialPluginInstallationOptions,
  journal: Journal,
  snapshot?: OfficialPluginCatalogSnapshot,
): Promise<OfficialPluginCatalogSnapshot | undefined> {
  if (!options.includeMemoryProvider || journal.plugins.some((p) => p.pluginId === MEMORY_PLUGIN_ID)) return undefined;
  if ((await options.inventory.read.instances.list(MEMORY_PLUGIN_ID)).length) return undefined;
  const catalog = snapshot ?? (await operationCatalogSnapshot(options, { journal }));
  options.signal?.throwIfAborted();
  if (catalog.status !== 'fresh') return undefined;
  const release = catalog.entries.find(
    (entry) =>
      entry.pluginId === MEMORY_PLUGIN_ID &&
      entry.catalogId === MEMORY_PLUGIN_ID &&
      entry.packageName === MEMORY_PACKAGE_NAME,
  );
  if (!release) return undefined;
  journal.plugins.push({
    pluginId: MEMORY_PLUGIN_ID,
    enabled: true,
    catalogId: release.catalogId,
    version: release.version,
    packageDigest: release.packageDigest,
    done: false,
  });
  return catalog;
}
async function prepareInstance(
  options: InitialPluginInstallationOptions,
  journal: Journal,
  p: InitialPluginRecord,
  catalogSnapshot?: OfficialPluginCatalogSnapshot,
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
    const installed = await installInitialRelease(options, p, catalogSnapshot);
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
async function installInitialRelease(
  options: InitialPluginInstallationOptions,
  p: InitialPluginRecord,
  catalogSnapshot?: OfficialPluginCatalogSnapshot,
) {
  const release = { version: p.version, packageDigest: p.packageDigest };
  return catalogSnapshot
    ? options.installer.installFromSnapshot(catalogSnapshot, p.catalogId, release)
    : options.installer.install(p.catalogId, release);
}
async function installPending(options: InitialPluginInstallationOptions, plan: InitialPluginPlan): Promise<void> {
  const { journal, catalogSnapshot, records = journal.plugins } = plan;
  for (const p of records) {
    if (p.done) continue;
    if (p.pluginId === AGENT_ACCESS_PLUGIN_ID) {
      p.done = true;
      await saveJournal(options.statePath, journal);
      continue;
    }
    if (p.prepared) continue;
    try {
      await prepareInstance(options, journal, p, catalogSnapshot);
    } catch (error) {
      options.signal?.throwIfAborted();
      options.onFailure(p.pluginId, error);
    }
  }
}
async function operationCatalogSnapshot(
  options: InitialPluginInstallationOptions,
  plan: InitialPluginPlan,
): Promise<OfficialPluginCatalogSnapshot> {
  if (plan.catalogSnapshot) return plan.catalogSnapshot;
  try {
    return await initialRead(() => options.catalog.snapshot(), options.signal);
  } catch {
    options.signal?.throwIfAborted();
    return { entries: [], status: 'degraded', checkedAt: null, errorCode: 'CATALOG_FETCH_FAILED' };
  }
}
async function activateInstalled(options: InitialPluginInstallationOptions, plan: InitialPluginPlan): Promise<void> {
  options.signal?.throwIfAborted();
  const { journal, records = journal.plugins } = plan;
  if (!records.some((p) => !p.done && p.prepared && p.instanceId && p.revision !== undefined)) return;
  const catalogSnapshot = await operationCatalogSnapshot(options, plan);
  for (const p of records) {
    if (p.done || !p.prepared || !p.instanceId || p.revision === undefined) continue;
    try {
      const instance = await options.inventory.read.instances.get(p.instanceId);
      options.signal?.throwIfAborted();
      // Any user/lifecycle change wins over the initial default, including uninstall.
      if (instance?.lifecycleState === 'installed' && instance.lifecycleRevision === p.revision)
        await options.activate(p.pluginId, p.instanceId, p.revision, catalogSnapshot);
      p.done = true;
      await saveJournal(options.statePath, journal);
    } catch (error) {
      options.signal?.throwIfAborted();
      options.onFailure(p.pluginId, error);
    }
  }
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

async function prepareWithBundledDefaults(
  options: InitialPluginInstallationOptions,
  entries: readonly OfficialPluginCatalogEntry[],
) {
  const bundledIds = new Set(entries.map(({ pluginId }) => pluginId));
  options.signal?.throwIfAborted();
  const previous = await loadJournal(options.statePath);
  const journal: Journal = previous ?? { schemaVersion: 1, plugins: [] };
  if (!previous && !(await options.inventory.hasRecords())) journal.remoteSelectionPending = true;
  for (const entry of entries) {
    options.signal?.throwIfAborted();
    if (entry.distribution !== 'bundled') throw new Error('Initial distribution defaults require bundled archives');
    if (options.bundledLocalArchiveMigrations?.has(entry.pluginId) && options.replaceBundledLocalArchive) {
      const inventory = await options.inventory.snapshot({ pluginId: entry.pluginId, currentOnly: true });
      const current = inventory.instances.find((instance) => instance.lifecycleState === 'installed');
      const installed = inventory.packages.find((record) => record.packageDigest === current?.packageDigest);
      if (isBundledArchivePromotion(entry, installed)) {
        options.signal?.throwIfAborted();
        await options.replaceBundledLocalArchive(entry, inventory).catch((error: unknown) => {
          options.signal?.throwIfAborted();
          options.onFailure(entry.pluginId, error);
        });
      }
    }
    const pending = journal.plugins.find((p) => p.pluginId === entry.pluginId);
    if (!pending && !(await options.inventory.read.instances.list(entry.pluginId)).length) {
      journal.plugins.push({
        pluginId: entry.pluginId,
        catalogId: entry.catalogId,
        version: entry.version,
        packageDigest: entry.packageDigest,
        enabled: true,
        done: false,
      });
    } else if (pending && !pending.done && !pending.instanceId && pending.packageDigest !== entry.packageDigest) {
      // No install receipt exists. The previous packaged bytes are no longer available for first install.
      pending.catalogId = entry.catalogId;
      pending.version = entry.version;
      pending.packageDigest = entry.packageDigest;
    }
  }
  options.signal?.throwIfAborted();
  await saveJournal(options.statePath, journal);
  const bundled: InitialPluginPlan = {
    journal,
    records: journal.plugins.filter((p) => bundledIds.has(p.pluginId)),
    catalogSnapshot: { entries, status: 'fresh', checkedAt: null },
  };
  await installPending(options, bundled);
  return {
    async activate() {
      await activateInstalled(options, bundled);
      let catalogSnapshot: OfficialPluginCatalogSnapshot | undefined;
      if (journal.remoteSelectionPending) {
        const remote = await readRemoteSelection(options, bundledIds).catch((error: unknown) => {
          options.signal?.throwIfAborted();
          options.onFailure('initial-plugins', error);
        });
        if (remote) {
          journal.plugins.push(...remote.plugins);
          delete journal.remoteSelectionPending;
          await appendMemoryDefault(options, journal, remote.catalog);
          await saveJournal(options.statePath, journal);
          catalogSnapshot = remote.catalog;
        }
      } else {
        catalogSnapshot = await appendMemoryDefault(options, journal);
        if (catalogSnapshot) await saveJournal(options.statePath, journal);
      }
      const records = journal.plugins.filter((p) => !bundledIds.has(p.pluginId));
      if (!records.some((p) => !p.done)) return;
      const plan = { journal, records, catalogSnapshot };
      plan.catalogSnapshot ??= await operationCatalogSnapshot(options, plan);
      await installPending(options, plan);
      await activateInstalled(options, plan);
    },
  };
}

/** Called before recovery; activation is explicitly deferred until the Host has listened. */
export async function prepareInitialPluginInstallation(options: InitialPluginInstallationOptions) {
  if (options.bundledDefaults?.length) return prepareWithBundledDefaults(options, options.bundledDefaults);
  const initialPlan = await begin(options);
  const plan =
    initialPlan.catalogSnapshot || !initialPlan.journal.plugins.some((p) => !p.done)
      ? initialPlan
      : { ...initialPlan, catalogSnapshot: await operationCatalogSnapshot(options, initialPlan) };
  await installPending(options, plan);
  return { activate: () => activateInstalled(options, plan) };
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
  readonly bundledLocalArchiveMigrations?: ReadonlySet<string>;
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
    includeMemoryProvider: true,
    bundledDefaults: options.bundledDefaults,
    bundledLocalArchiveMigrations: options.bundledLocalArchiveMigrations,
    replaceBundledLocalArchive: async (entry, inventory) => {
      await managerRuntime.officialInstaller.installFromSnapshot(
        { entries: [entry], status: 'fresh', checkedAt: null },
        entry.catalogId,
        { version: entry.version, packageDigest: entry.packageDigest },
        (candidate) => managerRuntime.localAdmission.admitVerifiedCatalogCandidate(inventory, candidate),
      );
    },
    loadSelection:
      options.loadSelection ??
      (() => loadMachinePluginCatalog(new URL('initial-plugins.json', OFFICIAL_PLUGIN_CATALOG_URL).href)),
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
