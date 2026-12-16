import { createHash } from 'node:crypto';
import type {
  PluginManagerCatalogProjection,
  PluginManagerConfigField,
  PluginManagerConfigureRequest,
  PluginManagerDetail,
  PluginManagerDetailResponse,
  PluginManagerInstallRequest,
  PluginManagerListItem,
  PluginManagerListResponse,
  PluginManagerOperation,
  PluginManagerSetEnabledRequest,
  PluginManagerUninstallRequest,
  PluginPdlFragment,
  PluginPdlResponse,
} from '@cat-cafe/shared';
import { type PluginPdlSubtree, pluginDescriptionVariants, pluginPdlSplit } from '@cat-cafe/shared';
import { AGENT_ACCESS_PLUGIN_ID } from '@clowder-ai/agent-contract';
import {
  isPluginDeliveryReceipt,
  type PluginDeliveryReceipt,
  type PluginMessageDelivery,
} from '@clowder-ai/plugin-contract';
import { type RequestStageTracker, trackStage } from '../../../utils/request-stage-progress.js';
import { BUNDLED_FEEDBACK_PLUGIN_ID, isSupersededBundledFeedbackPlugin } from '../bundled-plugin-definitions.js';
import type { PluginInventoryStore } from '../host-inventory/ports.js';
import type { PluginInventorySnapshot } from '../host-inventory/types.js';
import { MEMORY_PLUGIN_ID } from '../host-surface/memory/memory-plugin-host.js';
import type { OfficialPluginReleaseFence } from '../official-package-installer.js';
import type { PluginAddressedTargets } from './addressing/plugin-addressed-targets.js';
import { connectorPermissionsProjection } from './connector-settings.js';
import {
  candidateMatchesInstalledSource,
  type PluginManagerCatalogCandidate,
  type PluginManagerProjectionOverrides,
  pluginManagerContributionsFromManifest,
  projectPluginManagerCatalogCandidate,
} from './plugin-manager-projection.js';
import { PluginPackageQuarantineStoreError } from './plugin-package-quarantine.js';

export interface PluginManagerCatalogSnapshot {
  readonly candidates: readonly PluginManagerCatalogCandidate[];
  readonly status: PluginManagerCatalogProjection['status'];
  readonly refreshedAt: number | null;
  readonly message?: string;
}

export interface PluginManagerCatalogPort {
  snapshot(): Promise<PluginManagerCatalogSnapshot>;
  /** Host-owned entries available without remote discovery or repository refresh. */
  localSnapshot?(): Promise<PluginManagerCatalogSnapshot>;
}

export interface PluginManagerInstalledPackagesPort {
  /** Current installed packages, including local archives absent from the catalog. */
  list(): Promise<readonly PluginManagerDetail[]>;
}

export interface PluginManagerStateProjectionPort {
  read(
    candidate: PluginManagerCatalogCandidate,
    inventory: PluginInventorySnapshot,
  ): Promise<PluginManagerProjectionOverrides>;
}

export interface PluginManagerMutationResult {
  readonly pluginId: string;
  readonly pluginInstanceId: string | null;
}

export interface PluginManagerInstallPort {
  retainedRelease?(pluginId: string): Promise<OfficialPluginReleaseFence | undefined>;
  install(input: {
    readonly request: PluginManagerInstallRequest;
    readonly candidate?: PluginManagerCatalogCandidate;
  }): Promise<PluginManagerMutationResult>;
}

export interface PluginManagerLifecyclePort {
  repair?(pluginInstanceId: string, expectedRevision: number): Promise<void>;
  setEnabled(pluginInstanceId: string, enabled: boolean, expectedRevision: number): Promise<void>;
  uninstall(pluginInstanceId: string, expectedRevision: number): Promise<void>;
}

export interface PluginManagerQuarantinePort {
  list(): Promise<readonly PluginManagerDetail[]>;
  remove(pluginId: string, expectedRevision: number): Promise<void>;
}

/** Typed detail contribution, deliberately separate from the six generic management operations. */
export interface PluginManagerConfigurationPort {
  fields(pluginId: string): Promise<readonly PluginManagerConfigField[] | undefined>;
  /** Reconcile static defaults/no-required-fields immediately after idempotent admission. */
  reconcile?(pluginId: string, pluginInstanceId: string): Promise<void>;
  configure(pluginId: string, pluginInstanceId: string, request: PluginManagerConfigureRequest): Promise<void>;
  configureBootstrapRoot?(
    pluginId: string,
    pluginInstanceId: string,
    request: PluginManagerConfigureRequest,
  ): Promise<void>;
}

export interface PluginManagerServiceOptions {
  readonly addressedTargets?: PluginAddressedTargets;
  /** An installed package's console files (app.js, i18n) beside its manifest's pdl section. */
  readonly consoleFiles?: (
    pluginId: string,
    stage?: RequestStageTracker,
  ) => Promise<{ pdl?: PluginPdlFragment } & Pick<PluginPdlFragment, 'components' | 'i18n'>>;
  readonly consolePdl?: (
    digest: string,
    declared?: boolean,
  ) => Promise<NonNullable<PluginManagerListItem['consolePdl']>>;
  /** Build-time declaration that the installed package ships Host console files. */
  readonly consolePdlDeclared?: (pluginId: string) => boolean | undefined;
  readonly delivery?: { deliver(instanceId: string, input: PluginMessageDelivery): Promise<PluginDeliveryReceipt> };
  readonly catalog: PluginManagerCatalogPort;
  readonly inventory: Pick<PluginInventoryStore, 'snapshot'>;
  readonly installedPackages?: PluginManagerInstalledPackagesPort;
  readonly stateProjection?: PluginManagerStateProjectionPort;
  readonly installer?: PluginManagerInstallPort;
  readonly lifecycle?: PluginManagerLifecyclePort;
  readonly quarantine?: PluginManagerQuarantinePort;
  readonly configuration?: PluginManagerConfigurationPort;
  /** Told when a plugin's running operation starts or ends. */
  readonly operationChanged?: (pluginId: string) => void;
}

export type PluginManagerServiceErrorCode =
  | 'PLUGIN_NOT_FOUND'
  | 'CATALOG_MISMATCH'
  | 'ACTION_NOT_ALLOWED'
  | 'STALE_REVISION'
  | 'INSTALL_UNAVAILABLE'
  | 'LIFECYCLE_UNAVAILABLE'
  | 'RUNTIME_START_FAILED'
  | 'CONFIGURATION_UNAVAILABLE'
  | 'AUDIT_UNAVAILABLE'
  | 'INVALID_CONFIGURATION';

export interface PluginManagerSafeDiagnostic {
  readonly packageManager: string;
  readonly phase: 'install' | 'build';
  readonly exitCode: number | null;
  readonly stderrExcerpt: string;
}

export class PluginManagerServiceError extends Error {
  constructor(
    readonly code: PluginManagerServiceErrorCode,
    message: string,
    readonly diagnostic?: PluginManagerSafeDiagnostic,
  ) {
    super(message);
    this.name = 'PluginManagerServiceError';
  }
}

const unavailableCatalog: PluginManagerCatalogSnapshot = {
  candidates: [],
  status: 'unavailable',
  refreshedAt: null,
  message: 'Plugin catalog is unavailable.',
};

const loadingCatalog: PluginManagerCatalogSnapshot = {
  candidates: [],
  status: 'loading',
  refreshedAt: null,
  message: 'Loading available plugins; installed plugins are ready.',
};

function catalogProjection(snapshot: PluginManagerCatalogSnapshot): PluginManagerCatalogProjection {
  return {
    status: snapshot.status,
    refreshedAt: snapshot.refreshedAt,
    ...(snapshot.message === undefined ? {} : { message: snapshot.message }),
  };
}

function searchableText(plugin: PluginManagerListItem): string {
  return [
    plugin.pluginId,
    plugin.displayName,
    ...(plugin.description === undefined ? [] : pluginDescriptionVariants(plugin.description)),
    plugin.publisher,
    plugin.summaryZh,
    ...(plugin.keywords ?? []),
    ...(plugin.capabilityTags ?? []),
    plugin.source.packageName,
    ...plugin.capabilitySummary.flatMap((capability) => [capability.id, capability.name]),
  ]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLocaleLowerCase();
}

function detailFromListItem(plugin: PluginManagerListItem): PluginManagerDetail {
  return {
    ...plugin,
    capabilities: plugin.capabilitySummary.map((capability) => ({ ...capability })),
    configFields: [],
  };
}

function installedCandidate(plugin: PluginManagerDetail): PluginManagerCatalogCandidate {
  return {
    catalogId: plugin.source.kind === 'catalog' ? plugin.source.catalogId : `inventory:${plugin.pluginId}`,
    pluginId: plugin.pluginId,
    packageName: plugin.source.packageName ?? `local:${plugin.pluginId}`,
    version: plugin.installedVersion ?? plugin.availableVersion ?? '0.0.0',
    packageDigest: plugin.packageDigest,
    ...(plugin.source.kind === 'git' ? { directorySource: plugin.source } : {}),
    displayName: plugin.displayName,
    ...(plugin.description === undefined ? {} : { description: plugin.description }),
    ...(plugin.icon === undefined ? {} : { icon: plugin.icon }),
    ...(plugin.iconBg === undefined ? {} : { iconBg: plugin.iconBg }),
    ...(plugin.publisher === undefined ? {} : { publisher: plugin.publisher }),
    ownerAuthRequired: plugin.auth !== 'not-required',
    ...(plugin.contributions === undefined ? {} : { contributions: plugin.contributions }),
  };
}

function installedOverrides(plugin: PluginManagerDetail): PluginManagerProjectionOverrides {
  return {
    authState: plugin.auth,
    configState: plugin.config,
    intentState: plugin.intent,
  };
}

function mergeInstalledProjection(plugin: PluginManagerDetail, projected: PluginManagerListItem): PluginManagerDetail {
  const active = new Map(projected.capabilitySummary.map((capability) => [capability.id, capability.active]));
  return {
    ...plugin,
    ...projected,
    capabilities: plugin.capabilities.map((capability) => ({
      ...capability,
      active: active.get(capability.id) ?? false,
    })),
  };
}

function catalogDetail(
  plugin: PluginManagerListItem,
  candidate: PluginManagerCatalogCandidate,
  inventory: PluginInventorySnapshot,
): PluginManagerDetail {
  const installedManifest =
    plugin.pluginInstanceId === null
      ? undefined
      : (inventory.packages.find((item) => item.packageDigest === plugin.packageDigest)?.manifest ?? undefined);
  const contributions = installedManifest
    ? pluginManagerContributionsFromManifest(installedManifest)
    : candidate.contributions;
  return {
    ...detailFromListItem(plugin),
    ...(contributions === undefined
      ? {}
      : { contributions: contributions.map((contribution) => ({ ...contribution })) }),
    ...(installedManifest?.steps === undefined
      ? {}
      : {
          steps: installedManifest.steps.map((step) =>
            'mode' in step && typeof step.mode === 'string' ? { text: step.text, mode: step.mode } : step.text,
          ),
        }),
    ...connectorPermissionsProjection(installedManifest),
    ...(installedManifest === undefined ? {} : { testable: installedManifest.test !== undefined }),
  };
}

function isCatalogInstallRequest(
  request: PluginManagerInstallRequest,
): request is Extract<PluginManagerInstallRequest, { source: { kind: 'catalog' } }> {
  return request.source.kind === 'catalog';
}

function quarantineAppliesTo(current: PluginManagerListItem | undefined, quarantined: PluginManagerDetail): boolean {
  if (current?.artifact === 'installed') return false;
  if (
    current?.source.kind === 'catalog' &&
    quarantined.source.kind === 'catalog' &&
    current.packageDigest !== quarantined.packageDigest
  ) {
    return false;
  }
  return true;
}

interface ProjectedPluginEntry {
  readonly plugin: PluginManagerListItem;
  readonly detail?: PluginManagerDetail;
  readonly installedSourceCandidate?: PluginManagerCatalogCandidate;
}

/** Short-lived reuse for the expensive installed-package console read behind `pdl/*`. */
const PDL_FRAGMENT_CACHE_TTL_MS = 15_000;

export class PluginManagerService {
  private readonly operations = new Map<string, PluginManagerOperation>();
  private readonly pdlFragments = new Map<string, { identity: string; at: number; fragment: PluginPdlFragment }>();

  constructor(private readonly options: PluginManagerServiceOptions) {}

  /** Ordinary Queue calls this boundary with the immutable instance recipient. */
  async deliverAddressed(instanceId: string, input: PluginMessageDelivery): Promise<PluginDeliveryReceipt> {
    const target = (await this.options.addressedTargets?.list())?.find((t) => t.id === instanceId);
    if (!target || !this.options.delivery) throw new Error('Addressed plugin is unavailable');
    const receipt = await this.options.delivery.deliver(instanceId, input);
    if (!isPluginDeliveryReceipt(receipt) || receipt.deliveryId !== input.deliveryId) {
      throw new Error('Plugin delivery receipt mismatch');
    }
    return receipt;
  }

  private async running<T>(pluginId: string, operation: PluginManagerOperation, run: () => Promise<T>): Promise<T> {
    if (this.operations.has(pluginId)) return run();
    this.operations.set(pluginId, operation);
    this.options.operationChanged?.(pluginId);
    try {
      return await run();
    } finally {
      this.operations.delete(pluginId);
      this.options.operationChanged?.(pluginId);
    }
  }

  async list(): Promise<PluginManagerListResponse> {
    return this.withConsolePdl((await this.project()).response);
  }

  private async withConsolePdl(response: PluginManagerListResponse): Promise<PluginManagerListResponse> {
    const read = this.options.consolePdl;
    if (!read) return response;
    const plugins = await Promise.all(
      response.plugins.map(async (plugin) => {
        if (plugin.artifact !== 'installed' || !plugin.packageDigest) return plugin;
        return {
          ...plugin,
          consolePdl: await read(plugin.packageDigest, this.options.consolePdlDeclared?.(plugin.pluginId)),
        };
      }),
    );
    return { ...response, plugins };
  }

  /** Legacy aggregate for clients that request all indexes in one response. */
  async pdl(stage?: RequestStageTracker): Promise<PluginPdlResponse> {
    const fragments: PluginPdlResponse['fragments'] = {};
    for (const [pluginId, fragment] of await this.installedFragments(undefined, stage)) {
      fragments[pluginId] = await trackStage(stage, 'pdl_assemble', () => this.pdlIndexFragment(fragment));
    }
    return { fragments };
  }

  async pdlIndex(pluginId: string, stage?: RequestStageTracker): Promise<{ fragment: PluginPdlFragment | null }> {
    const fragment = (await this.installedFragments(pluginId, stage)).get(pluginId);
    return {
      fragment: fragment ? await trackStage(stage, 'pdl_assemble', () => this.pdlIndexFragment(fragment)) : null,
    };
  }

  private pdlIndexFragment(fragment: PluginPdlFragment): PluginPdlFragment {
    const { index, subtree } = pluginPdlSplit(fragment);
    return { ...index, subtree: createHash('sha256').update(JSON.stringify(subtree)).digest('hex') };
  }

  async pdlSubtree(pluginId: string, beforeRequests?: () => Promise<void>): Promise<PluginPdlSubtree> {
    // The projected index is only a scheduling hint. Read the current package after any wait.
    const requests = this.pdlFragments.get(pluginId)?.fragment.requests;
    if (requests && Object.keys(requests).length) await beforeRequests?.();
    const fragment = (await this.installedFragments(pluginId)).get(pluginId);
    if (!fragment) throw new PluginManagerServiceError('PLUGIN_NOT_FOUND', `Unknown plugin ${pluginId}`);
    return pluginPdlSplit(fragment).subtree;
  }

  private async installedFragments(
    pluginId?: string,
    stage?: RequestStageTracker,
  ): Promise<Map<string, PluginPdlFragment>> {
    const inventory = await trackStage(stage, 'inventory_snapshot', () =>
      this.options.inventory.snapshot(pluginId === undefined ? undefined : { pluginId }),
    );
    const eligible = inventory.instances.flatMap((instance) => {
      if (instance.lifecycleState !== 'installed' || (pluginId !== undefined && instance.pluginId !== pluginId))
        return [];
      // The baked variant is the only feedback console this distribution registers.
      if (isSupersededBundledFeedbackPlugin(instance.pluginId, BUNDLED_FEEDBACK_PLUGIN_ID)) return [];
      const pkg = inventory.packages.find((item) => item.packageDigest === instance.packageDigest);
      return pkg?.packageState === 'installed' && pkg.manifest ? [instance] : [];
    });
    const out = new Map<string, PluginPdlFragment>();
    // A full scan also drops fragments for plugins that were uninstalled or replaced.
    if (pluginId === undefined) {
      const eligibleIds = new Set(eligible.map((instance) => instance.pluginId));
      for (const id of this.pdlFragments.keys()) {
        if (!eligibleIds.has(id)) this.pdlFragments.delete(id);
      }
    }
    // Package staging can spawn tar. Overlap just one pair and consume it in inventory order.
    for (let index = 0; index < eligible.length; index += 2) {
      const pending = eligible.slice(index, index + 2).map((instance) => {
        const id = instance.pluginId;
        // Content-addressed digest plus lifecycle revision invalidates the cache on install,
        // update, enable/disable and uninstall; the TTL only bounds incidental staleness.
        const identity = `${instance.packageDigest}:${instance.lifecycleRevision}`;
        const cached = this.pdlFragments.get(id);
        if (cached && cached.identity === identity && Date.now() - cached.at < PDL_FRAGMENT_CACHE_TTL_MS) {
          return {
            id,
            identity,
            cached: true as const,
            result: Promise.resolve({ pdl: structuredClone(cached.fragment) }),
          };
        }
        const read = (scope?: RequestStageTracker) =>
          trackStage(scope, 'console_read', () => this.options.consoleFiles?.(id, scope));
        const result = stage ? stage.branch(read) : read();
        // A later read can fail before the earlier result is consumed.
        void result.catch(() => undefined);
        return { id, identity, cached: false as const, result };
      });
      for (const { id, identity, cached, result } of pending) {
        const { pdl, ...files } = (await result) ?? {};
        if (!pdl) continue;
        const fragment = { ...pdl, ...files };
        if (!cached) this.pdlFragments.set(id, { identity, at: Date.now(), fragment: structuredClone(fragment) });
        out.set(id, fragment);
      }
    }
    return out;
  }

  async listLocal(): Promise<PluginManagerListResponse> {
    return this.withConsolePdl((await this.project(undefined, await this.readLocalCatalog())).response);
  }

  async search(query: string): Promise<PluginManagerListResponse> {
    return (await this.project(query)).response;
  }

  async searchLocal(query: string): Promise<PluginManagerListResponse> {
    return (await this.project(query, await this.readLocalCatalog())).response;
  }

  async get(pluginId: string): Promise<PluginManagerDetailResponse> {
    const result = await this.project();
    return this.detailFromProjection(pluginId, result);
  }

  async getLocal(pluginId: string): Promise<PluginManagerDetailResponse> {
    const result = await this.project(undefined, await this.readLocalCatalog());
    return this.detailFromProjection(pluginId, result);
  }

  private async readLocalCatalog(): Promise<PluginManagerCatalogSnapshot> {
    return (await this.options.catalog.localSnapshot?.()) ?? loadingCatalog;
  }

  private async detailFromProjection(
    pluginId: string,
    result: Awaited<ReturnType<PluginManagerService['project']>>,
  ): Promise<PluginManagerDetailResponse> {
    const projected = result.entries.find((candidate) => candidate.plugin.pluginId === pluginId);
    if (!projected) throw new PluginManagerServiceError('PLUGIN_NOT_FOUND', `Unknown plugin ${pluginId}`);
    const listed = projected.detail ?? detailFromListItem(projected.plugin),
      operation = this.operations.get(pluginId),
      detail = operation ? { ...listed, operation } : listed;
    const target = (await this.options.addressedTargets?.known())?.find((t) => t.id === detail.pluginInstanceId);
    if (target)
      detail.address = {
        alias: target.alias,
        revision: target.addressRevision,
        ...(target.icon ? { icon: target.icon } : {}),
      };
    const retainedRollback =
      detail.artifact === 'installed' && detail.source.kind === 'catalog'
        ? await this.options.installer?.retainedRelease?.(pluginId)
        : undefined;
    const configurationFields = await this.options.configuration?.fields(pluginId);
    return {
      plugin: {
        ...detail,
        ...(retainedRollback && { retainedRollback }),
        ...(configurationFields && { configFields: configurationFields.map((field) => structuredClone(field)) }),
      },
      catalog: result.response.catalog,
    };
  }

  /**
   * Read/mutate path for one plugin: installed packages resolve from the local projection, so a
   * slow or unreachable online directory cannot delay or fail them. Only a plugin the local
   * projection does not know falls back to the online-catalog projection (catalog-only candidates).
   */
  async getInstalled(pluginId: string): Promise<PluginManagerDetailResponse> {
    try {
      return await this.getLocal(pluginId);
    } catch (error) {
      // Older embedders may not provide the installed-package projection yet. Keep
      // them compatible without making the normal Host path wait for the catalog.
      if (!(error instanceof PluginManagerServiceError) || error.code !== 'PLUGIN_NOT_FOUND') throw error;
      return this.get(pluginId);
    }
  }

  async configure(pluginId: string, request: PluginManagerConfigureRequest): Promise<PluginManagerMutationResult> {
    const current = (await this.getInstalled(pluginId)).plugin;
    const instance = this.requireCurrentInstance(current, request.expectedRevision);
    if (!this.options.configuration) {
      throw new PluginManagerServiceError(
        'CONFIGURATION_UNAVAILABLE',
        'Plugin configuration contribution is unavailable',
      );
    }
    await this.options.configuration.configure(pluginId, instance.pluginInstanceId, request);
    return { pluginId, pluginInstanceId: instance.pluginInstanceId };
  }

  async configureBootstrapRoot(
    pluginId: string,
    request: PluginManagerConfigureRequest,
  ): Promise<PluginManagerMutationResult> {
    const current = (await this.get(pluginId)).plugin;
    const instance = this.requireCurrentInstance(current, request.expectedRevision);
    if (!this.options.configuration?.configureBootstrapRoot)
      throw new PluginManagerServiceError('AUDIT_UNAVAILABLE', 'Plugin audit log is unavailable');
    await this.options.configuration.configureBootstrapRoot(pluginId, instance.pluginInstanceId, request);
    return { pluginId, pluginInstanceId: instance.pluginInstanceId };
  }

  async install(
    request: PluginManagerInstallRequest,
    beforeCatalogInstall?: (pluginId: string) => Promise<void>,
  ): Promise<PluginManagerMutationResult> {
    if (!this.options.installer) {
      throw new PluginManagerServiceError('INSTALL_UNAVAILABLE', 'Plugin installation is unavailable');
    }
    if (!isCatalogInstallRequest(request)) {
      const installed = await this.options.installer.install({ request });
      try {
        await this.reconcileInstalledConfiguration(installed);
        return installed;
      } finally {
        // The installer has committed a new package. Open consoles must reread its fragment.
        this.options.operationChanged?.(installed.pluginId);
      }
    }

    if (request.rollback) {
      if (request.source.catalogId !== MEMORY_PLUGIN_ID) {
        throw new PluginManagerServiceError('ACTION_NOT_ALLOWED', 'This catalog plugin has no retained rollback path');
      }
      const installer = this.options.installer;
      return this.running(MEMORY_PLUGIN_ID, 'install', () => installer.install({ request }));
    }

    const catalog = await this.readCatalog();
    const candidate = catalog.candidates.find((item) => item.catalogId === request.source.catalogId);
    if (!candidate) throw new PluginManagerServiceError('PLUGIN_NOT_FOUND', 'Unknown catalog plugin');
    if (candidate.version !== request.expectedVersion || candidate.packageDigest !== request.expectedDigest) {
      throw new PluginManagerServiceError(
        'CATALOG_MISMATCH',
        'Plugin catalog changed after the installation was selected',
      );
    }
    const inventory = await this.options.inventory.snapshot({
      currentOnly: true,
      pluginId: candidate.pluginId,
      packageDigests: typeof candidate.packageDigest === 'string' ? [candidate.packageDigest] : [],
    });
    const projected = projectPluginManagerCatalogCandidate(
      candidate,
      inventory,
      (await this.options.stateProjection?.read(candidate, inventory)) ?? {},
      'explicit',
    );
    const quarantined = (await this.options.quarantine?.list())?.find(
      (item) => item.pluginId === projected.pluginId && quarantineAppliesTo(projected, item),
    );
    const current = quarantined ?? projected;
    const explicitReplacement =
      current.artifact === 'installed' &&
      current.actions.uninstall &&
      current.diagnostic?.code !== 'PACKAGE_INCOMPATIBLE';
    if (!current.actions.install && !explicitReplacement) {
      throw new PluginManagerServiceError('ACTION_NOT_ALLOWED', 'Plugin cannot be installed from its current state');
    }
    await beforeCatalogInstall?.(candidate.pluginId);
    const installer = this.options.installer;
    return this.running(candidate.pluginId, 'install', async () => {
      const installed = await installer.install({ request, candidate });
      await this.reconcileInstalledConfiguration(installed);
      return installed;
    });
  }

  async update(
    pluginId: string,
    request: { expectedVersion: string; expectedRevision: number },
  ): Promise<PluginManagerMutationResult> {
    return this.running(pluginId, 'update', () => this.updateCurrent(pluginId, request));
  }

  private async updateCurrent(
    pluginId: string,
    request: { expectedVersion: string; expectedRevision: number },
  ): Promise<PluginManagerMutationResult> {
    const { entries } = await this.project();
    const entry = entries.find(({ plugin }) => plugin.pluginId === pluginId);
    if (!entry) throw new PluginManagerServiceError('PLUGIN_NOT_FOUND', `Unknown plugin ${pluginId}`);
    const { plugin: current, installedSourceCandidate: candidate } = entry;
    this.requireCurrentInstance(current, request.expectedRevision);
    if (!candidate || !current.actions.install || current.availableVersion !== request.expectedVersion) {
      throw new PluginManagerServiceError(
        'ACTION_NOT_ALLOWED',
        'No newer plugin release is available from the installed source',
      );
    }
    const git = candidate.directorySource;
    if (git?.marketplace) {
      return this.install({ source: { kind: 'git', url: git.url, marketplace: git.marketplace } });
    }
    if (!candidate.packageDigest) {
      throw new PluginManagerServiceError('ACTION_NOT_ALLOWED', 'Plugin update is not available');
    }
    return this.install({
      source: { kind: 'catalog', catalogId: candidate.catalogId },
      expectedVersion: candidate.version,
      expectedDigest: candidate.packageDigest,
    });
  }

  async setEnabled(pluginId: string, request: PluginManagerSetEnabledRequest): Promise<PluginManagerMutationResult> {
    const current = (await this.getInstalled(pluginId)).plugin;
    return this.setEnabledCurrent(pluginId, request, current);
  }

  /** Keeps one already-started operation on the catalog snapshot that selected its plugins. */
  async setEnabledFromCatalogSnapshot(
    catalog: PluginManagerCatalogSnapshot,
    pluginId: string,
    request: PluginManagerSetEnabledRequest,
  ): Promise<PluginManagerMutationResult> {
    const current = await this.getFromCatalogSnapshot(pluginId, catalog);
    return this.setEnabledCurrent(pluginId, request, current);
  }

  private async setEnabledCurrent(
    pluginId: string,
    request: PluginManagerSetEnabledRequest,
    current: PluginManagerDetail,
  ): Promise<PluginManagerMutationResult> {
    const instance = this.requireCurrentInstance(current, request.expectedRevision);
    if (request.enabled && current.pluginId === AGENT_ACCESS_PLUGIN_ID)
      throw new PluginManagerServiceError('ACTION_NOT_ALLOWED', 'Legacy Agent Access runtime is retired');
    if (current.diagnostic?.code === 'PACKAGE_INCOMPATIBLE')
      throw new PluginManagerServiceError(
        'ACTION_NOT_ALLOWED',
        'Plugin version is incompatible; update or reinstall it',
      );
    if (current.intent === (request.enabled ? 'enabled' : 'disabled')) {
      return { pluginId, pluginInstanceId: instance.pluginInstanceId };
    }
    if (!current.actions.setEnabled) {
      throw new PluginManagerServiceError('ACTION_NOT_ALLOWED', 'Plugin cannot change enabled state now');
    }
    if (!this.options.lifecycle) {
      throw new PluginManagerServiceError('LIFECYCLE_UNAVAILABLE', 'Plugin lifecycle control is unavailable');
    }
    await this.options.lifecycle.setEnabled(instance.pluginInstanceId, request.enabled, request.expectedRevision);
    this.options.operationChanged?.(pluginId);
    return { pluginId, pluginInstanceId: instance.pluginInstanceId };
  }

  async repair(pluginId: string, request: { expectedRevision: number }): Promise<PluginManagerMutationResult> {
    const current = (await this.getInstalled(pluginId)).plugin;
    const instance = this.requireCurrentInstance(current, request.expectedRevision);
    if (!current.actions.repair) {
      throw new PluginManagerServiceError('ACTION_NOT_ALLOWED', 'Plugin does not have a repairable activation failure');
    }
    if (!this.options.lifecycle?.repair) {
      throw new PluginManagerServiceError('LIFECYCLE_UNAVAILABLE', 'Plugin repair is unavailable');
    }
    await this.options.lifecycle.repair(instance.pluginInstanceId, request.expectedRevision);
    return { pluginId, pluginInstanceId: instance.pluginInstanceId };
  }

  async uninstall(pluginId: string, request: PluginManagerUninstallRequest): Promise<PluginManagerMutationResult> {
    const current = (await this.getInstalled(pluginId)).plugin;
    if (current.artifact === 'quarantined') {
      return this.removeQuarantinedPackage(pluginId, current, request.expectedRevision);
    }
    const instance = this.requireCurrentInstance(current, request.expectedRevision);
    if (!current.actions.uninstall) {
      throw new PluginManagerServiceError('ACTION_NOT_ALLOWED', 'Plugin cannot be uninstalled now');
    }
    if (!this.options.lifecycle) {
      throw new PluginManagerServiceError('LIFECYCLE_UNAVAILABLE', 'Plugin lifecycle control is unavailable');
    }
    const lifecycle = this.options.lifecycle;
    await this.running(pluginId, 'uninstall', () =>
      lifecycle.uninstall(instance.pluginInstanceId, request.expectedRevision),
    );
    return { pluginId, pluginInstanceId: instance.pluginInstanceId };
  }

  private async removeQuarantinedPackage(
    pluginId: string,
    current: PluginManagerDetail,
    expectedRevision: number,
  ): Promise<PluginManagerMutationResult> {
    if (current.lifecycleRevision !== expectedRevision) {
      throw new PluginManagerServiceError(
        'STALE_REVISION',
        `Expected lifecycle revision ${expectedRevision}, current ${current.lifecycleRevision ?? 'none'}`,
      );
    }
    if (!current.actions.uninstall) {
      throw new PluginManagerServiceError('ACTION_NOT_ALLOWED', 'Quarantined package cannot be removed now');
    }
    if (!this.options.quarantine) {
      throw new PluginManagerServiceError('LIFECYCLE_UNAVAILABLE', 'Package quarantine control is unavailable');
    }
    try {
      await this.options.quarantine.remove(pluginId, expectedRevision);
    } catch (error) {
      if (error instanceof PluginPackageQuarantineStoreError && error.code === 'STALE_REVISION') {
        throw new PluginManagerServiceError('STALE_REVISION', error.message);
      }
      if (error instanceof PluginPackageQuarantineStoreError && error.code === 'NOT_FOUND') {
        throw new PluginManagerServiceError('PLUGIN_NOT_FOUND', error.message);
      }
      throw new PluginManagerServiceError('LIFECYCLE_UNAVAILABLE', 'Package quarantine removal failed');
    }
    return { pluginId, pluginInstanceId: null };
  }

  private async reconcileInstalledConfiguration(installed: PluginManagerMutationResult): Promise<void> {
    if (!this.options.configuration?.reconcile) return;
    if (installed.pluginInstanceId === null) {
      throw new PluginManagerServiceError('INSTALL_UNAVAILABLE', 'Plugin installation returned no instance');
    }
    await this.options.configuration.reconcile(installed.pluginId, installed.pluginInstanceId);
  }

  private async getFromCatalogSnapshot(
    pluginId: string,
    catalog: PluginManagerCatalogSnapshot,
  ): Promise<PluginManagerDetail> {
    const result = await this.project(undefined, catalog);
    const projected = result.entries.find((candidate) => candidate.plugin.pluginId === pluginId);
    if (!projected) throw new PluginManagerServiceError('PLUGIN_NOT_FOUND', `Unknown plugin ${pluginId}`);
    return projected.detail ?? detailFromListItem(projected.plugin);
  }

  private async projectInstalled(
    installed: PluginManagerDetail,
    inventory: PluginInventorySnapshot,
  ): Promise<{ readonly plugin: PluginManagerListItem; readonly detail: PluginManagerDetail }> {
    const hasCurrentInstance = inventory.instances.some(
      (instance) => instance.pluginId === installed.pluginId && instance.lifecycleState === 'installed',
    );
    if (!hasCurrentInstance) return { plugin: installed, detail: installed };
    const candidate = installedCandidate(installed);
    const overrides = {
      ...installedOverrides(installed),
      ...((await this.options.stateProjection?.read(candidate, inventory)) ?? {}),
    };
    const projected = projectPluginManagerCatalogCandidate(candidate, inventory, overrides);
    return { plugin: projected, detail: mergeInstalledProjection(installed, projected) };
  }

  private async project(
    query?: string,
    fixedCatalog?: PluginManagerCatalogSnapshot,
  ): Promise<{
    readonly response: PluginManagerListResponse;
    readonly entries: readonly ProjectedPluginEntry[];
  }> {
    const catalog = fixedCatalog ?? (await this.readCatalog());
    const [inventory, installedPackages, quarantines] = await Promise.all([
      this.options.inventory.snapshot({
        currentOnly: true,
        packageDigests: catalog.candidates
          .map((r) => r.packageDigest)
          .filter((v): v is string => typeof v === 'string'),
      }),
      this.options.installedPackages?.list() ?? Promise.resolve([]),
      this.options.quarantine?.list() ?? Promise.resolve([]),
    ]);
    const installedPackagesById = new Map(
      inventory.instances
        .filter((instance) => instance.lifecycleState === 'installed')
        .map((instance) => [
          instance.pluginId,
          inventory.packages.find((item) => item.packageDigest === instance.packageDigest),
        ]),
    );
    // Existing Git provenance records the repository URL, while marketplace IDs also distinguish branches.
    const matchingGitSources = new Map<string, Set<string>>();
    for (const candidate of catalog.candidates) {
      const sourceId = candidate.directorySource?.marketplace?.sourceId;
      if (!sourceId || !candidateMatchesInstalledSource(candidate, installedPackagesById.get(candidate.pluginId)))
        continue;
      const sources = matchingGitSources.get(candidate.pluginId) ?? new Set<string>();
      sources.add(sourceId);
      matchingGitSources.set(candidate.pluginId, sources);
    }
    const projectedPublished = await Promise.all(
      catalog.candidates.map(async (candidate) => {
        const ambiguous = (matchingGitSources.get(candidate.pluginId)?.size ?? 0) > 1;
        const plugin = projectPluginManagerCatalogCandidate(
          candidate,
          inventory,
          (await this.options.stateProjection?.read(candidate, inventory)) ?? {},
          ambiguous ? 'ambiguous' : 'recorded',
        );
        const matchesSource = candidateMatchesInstalledSource(candidate, installedPackagesById.get(candidate.pluginId));
        return {
          plugin,
          detail: catalogDetail(plugin, candidate, inventory),
          ...(matchesSource && !ambiguous ? { installedSourceCandidate: candidate } : {}),
        };
      }),
    );
    const byPluginId = new Map<string, ProjectedPluginEntry>();
    for (const entry of projectedPublished) {
      const current = byPluginId.get(entry.plugin.pluginId);
      if (
        !current ||
        (entry.installedSourceCandidate &&
          (!current.installedSourceCandidate || (entry.plugin.actions.install && !current.plugin.actions.install)))
      )
        byPluginId.set(entry.plugin.pluginId, entry);
    }
    for (const installed of installedPackages) {
      if (byPluginId.has(installed.pluginId)) continue;
      byPluginId.set(installed.pluginId, await this.projectInstalled(installed, inventory));
    }
    for (const plugin of quarantines) {
      const current = byPluginId.get(plugin.pluginId);
      if (!quarantineAppliesTo(current?.plugin, plugin)) continue;
      byPluginId.set(plugin.pluginId, { plugin, detail: plugin });
    }
    const normalizedQuery = query?.trim().toLocaleLowerCase() ?? '';
    const entries = [...byPluginId.values()]
      .filter(({ plugin }) => normalizedQuery.length === 0 || searchableText(plugin).includes(normalizedQuery))
      .sort((left, right) => left.plugin.displayName.localeCompare(right.plugin.displayName));
    return {
      response: {
        // A display list shows only the feedback variant baked into this build.
        // Details and entries keep the superseded install so its state stays intact.
        plugins: entries.flatMap(({ plugin }) => {
          if (isSupersededBundledFeedbackPlugin(plugin.pluginId, BUNDLED_FEEDBACK_PLUGIN_ID)) return [];
          const operation = this.operations.get(plugin.pluginId);
          return [operation ? { ...plugin, operation } : plugin];
        }),
        catalog: catalogProjection(catalog),
      },
      entries,
    };
  }

  private async readCatalog(): Promise<PluginManagerCatalogSnapshot> {
    try {
      return await this.options.catalog.snapshot();
    } catch {
      return unavailableCatalog;
    }
  }

  private requireCurrentInstance(
    plugin: PluginManagerListItem,
    expectedRevision: number,
  ): { pluginInstanceId: string; lifecycleRevision: number } {
    if (plugin.pluginInstanceId === null || plugin.lifecycleRevision === null || plugin.artifact !== 'installed') {
      throw new PluginManagerServiceError('ACTION_NOT_ALLOWED', 'Plugin is not installed');
    }
    if (plugin.lifecycleRevision !== expectedRevision) {
      throw new PluginManagerServiceError(
        'STALE_REVISION',
        `Expected lifecycle revision ${expectedRevision}, current ${plugin.lifecycleRevision}`,
      );
    }
    return { pluginInstanceId: plugin.pluginInstanceId, lifecycleRevision: plugin.lifecycleRevision };
  }
}
