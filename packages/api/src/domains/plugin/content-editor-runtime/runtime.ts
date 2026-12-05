import type { ContentEditorProviderContribution } from '@clowder-ai/plugin-contract';
import { WIRE_VERSION } from '@clowder-ai/plugin-contract';
import type { BundledPluginRuntime } from '../builtin-runtime/carriers/bundled-runtime-carrier.js';
import { startFailureRecord } from '../diagnostics/plugin-start-failure.js';
import { type StaticSurfaceServer, startStaticSurfaceServer } from '../external-runtime/static-surface-server.js';
import type { VerifiedPluginPackage, VerifiedPluginPackageLocator } from '../external-runtime/types.js';
import type { BuiltinBrokerConnection } from '../host-broker/builtin-loopback.js';
import type { HostBrokerControlPlane } from '../host-broker/control-plane.js';
import type { HostBrokerStore } from '../host-broker/ports.js';
import { StaticFeatureAuthority } from '../host-broker/static-feature-authority.js';
import { HostBrokerError } from '../host-broker/types.js';
import type { PluginInventoryStore } from '../host-inventory/ports.js';
import type { ExecutablePluginPackageRecord } from '../host-inventory/types.js';
import { type StaticContentProviderContribution, staticContentProviderContributions } from './admission.js';
import {
  type EditorFailureObservation,
  EditorHeartbeatDiagnostics,
  type EditorRuntimeFailureReport,
  logEditorRuntimeFailure,
} from './failure-diagnostics.js';

interface Options {
  readonly inventory: PluginInventoryStore;
  readonly brokerStore: HostBrokerStore;
  readonly broker: HostBrokerControlPlane;
  readonly packages: VerifiedPluginPackageLocator;
  readonly parentOrigin: string;
  readonly now?: () => number;
  readonly onRevoke?: (installationInstanceId: string) => Promise<void>;
  readonly onFailure?: (report: EditorRuntimeFailureReport) => void;
}

type SurfaceKind = StaticContentProviderContribution['type'];
interface PluginContentSurfaceHandle<Kind extends SurfaceKind> {
  readonly contribution: Extract<StaticContentProviderContribution, { type: Kind }>;
  readonly installationInstanceId: string;
  readonly packageDigest: string;
  readonly providerVersion: string;
  readonly lifecycleRevision: number;
  readonly executionLease: string;
  readonly featureId: string;
  readonly integrityEpoch: number;
  readonly activationRevision: number;
  readonly rendererOrigin: string;
  readonly entrypointPath: string;
  readonly parentOrigin: string;
}

export type PluginContentEditorHandle = PluginContentSurfaceHandle<ContentEditorProviderContribution['type']>;

interface ActivePackage {
  readonly packageDigest: string;
  readonly lifecycleRevision: number;
  readonly package: VerifiedPluginPackage;
  readonly connection: BuiltinBrokerConnection;
  readonly servers: Map<string, StaticSurfaceServer>;
  timer?: ReturnType<typeof setTimeout>;
  verifyingPackage?: boolean;
  closing?: Promise<void>;
  ready: boolean;
  canRecoverExpiredLease: boolean;
  failure?: EditorRuntimeFailureReport;
}

/** Trusted Host adapter for the admitted static transport class. It imports no
 * package code and exposes no plugin-side bootstrap or effect APIs.
 */
export class ContentEditorPluginRuntime implements BundledPluginRuntime {
  readonly features: StaticFeatureAuthority;
  private readonly active = new Map<string, ActivePackage>();
  private readonly starting = new Map<string, { controller: AbortController; promise: Promise<void> }>();

  constructor(private readonly options: Options) {
    this.features = new StaticFeatureAuthority({
      inventory: options.inventory,
      store: options.brokerStore,
      broker: options.broker,
      ...(options.now === undefined ? {} : { now: options.now }),
      verifyActivePackage: async (id, digest) => {
        const run = this.active.get(id);
        if (!run || run.packageDigest !== digest) throw new Error('active package is unavailable');
        await this.verifySurfacePackage(run);
      },
    });
  }

  /** This runtime implements any package whose manifest is the narrow static-editor
   * shape — a manifest-derived claim, so no pluginId reaches carrier selection. */
  claims(packageRecord: Pick<ExecutablePluginPackageRecord, 'manifest'>): boolean {
    return staticContentProviderContributions(packageRecord.manifest).length > 0;
  }

  start(id: string): Promise<void> {
    if (this.active.has(id) || this.starting.has(id)) return Promise.reject(new Error('editor already active'));
    return this.trackStart(id, (signal) => this.activate(id, signal));
  }

  private trackStart(id: string, operation: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const controller = new AbortController();
    const promise = operation(controller.signal).finally(() => this.starting.delete(id));
    this.starting.set(id, { controller, promise });
    return promise;
  }

  async stop(id: string, reason: string): Promise<void> {
    const pending = this.starting.get(id);
    if (pending) {
      pending.controller.abort();
      await pending.promise.catch(() => undefined);
    }
    await this.close(id, reason);
  }

  resolve(id: string, providerId: string): Promise<PluginContentEditorHandle | undefined> {
    return this.resolveProvider(id, providerId, 'content-editor-provider');
  }

  async resolvePreview(id: string, providerId: string) {
    // Keep an open request pending while its installed provider finishes startup verification.
    await this.starting.get(id)?.promise.catch(() => undefined);
    return this.resolveProvider(id, providerId, 'content-preview-provider');
  }

  private async resolveProvider<Kind extends SurfaceKind>(
    id: string,
    providerId: string,
    kind: Kind,
  ): Promise<PluginContentSurfaceHandle<Kind> | undefined> {
    const run = this.active.get(id);
    if (!run?.ready) return undefined;
    const lease = await this.features.resolve(id, providerId);
    const server = lease && run.servers.get(lease.featureId);
    const contribution = staticContentProviderContributions(run.package.manifest).find(
      (item): item is Extract<StaticContentProviderContribution, { type: Kind }> =>
        item.id === providerId && item.type === kind,
    );
    if (!lease || !server || !contribution || this.active.get(id) !== run) return undefined;
    return {
      contribution,
      installationInstanceId: id,
      packageDigest: lease.packageRevision,
      providerVersion: run.package.manifest.version,
      lifecycleRevision: lease.lifecycleRevision,
      executionLease: lease.executionLease,
      featureId: lease.featureId,
      integrityEpoch: lease.integrityEpoch,
      activationRevision: lease.activationRevision,
      rendererOrigin: server.origin,
      entrypointPath: `${server.pathPrefix}${contribution.surface.entrypoint}`,
      parentOrigin: this.options.parentOrigin,
    };
  }

  private async activate(
    id: string,
    signal: AbortSignal,
    replacement?: Pick<ActivePackage, 'packageDigest' | 'lifecycleRevision'>,
  ): Promise<void> {
    let pkg: VerifiedPluginPackage | undefined;
    let connection: BuiltinBrokerConnection | undefined;
    try {
      const authority = await this.options.inventory.readAuthority(id);
      const instance = authority?.instance?.lifecycleState === 'installed' ? authority.instance : undefined;
      const installed = authority?.packageRecord;
      if (
        replacement &&
        (signal.aborted ||
          authority?.current?.pluginInstanceId !== id ||
          instance?.activationState !== 'enabled' ||
          instance.configReadiness !== 'ready' ||
          instance.packageDigest !== replacement.packageDigest ||
          instance.lifecycleRevision !== replacement.lifecycleRevision)
      )
        return;
      if (!instance || !installed?.manifest || staticContentProviderContributions(installed.manifest).length === 0)
        throw new Error('unsupported static editor');
      pkg = await this.options.packages.resolveInstalledPackage(instance.packageDigest);
      if (JSON.stringify(pkg.manifest) !== JSON.stringify(installed.manifest))
        throw new Error('editor package authority mismatch');
      signal.throwIfAborted();
      connection = await this.options.broker.openBuiltinConnection(id);
      const run: ActivePackage = {
        packageDigest: instance.packageDigest,
        lifecycleRevision: instance.lifecycleRevision,
        package: pkg,
        connection,
        servers: new Map(),
        ready: false,
        canRecoverExpiredLease: !replacement,
      };
      this.active.set(id, run);
      const binding = await connection.hello({
        pluginId: pkg.manifest.pluginId,
        packageDigest: instance.packageDigest,
        contractVersion: pkg.manifest.contractVersion,
        wireVersion: WIRE_VERSION,
      });
      signal.throwIfAborted();
      await connection.ready({ bindingNonce: binding.bindingNonce });
      // The Broker lease starts here, before feature activation and package verification finish.
      this.scheduleHeartbeat(id, run);
      for (const feature of pkg.manifest.features) {
        if ((await this.options.brokerStore.read.staticFeatures.getPreference(id, feature.id))?.enabled === false)
          continue;
        const pending = await this.features.begin(id, feature.id);
        signal.throwIfAborted();
        const ids = new Set((feature.contributions ?? []).map((r) => r.id));
        const contributions = staticContentProviderContributions(pkg.manifest).filter((c) => ids.has(c.id));
        const server = await startStaticSurfaceServer({
          package: pkg,
          contributions,
          containment: { kind: 'editor', parentOrigin: this.options.parentOrigin },
          isCurrent: async () => {
            if (!run.ready || this.active.get(id) !== run) return false;
            try {
              return await this.features.run(pending.executionLease, async () => true);
            } catch {
              return false;
            }
          },
          onFailure: () => {
            void this.fail(id, run).catch(() => undefined);
          },
        });
        run.servers.set(feature.id, server);
        signal.throwIfAborted();
        await this.features.commit(pending.executionLease);
      }
      signal.throwIfAborted();
      await pkg.verifyIntegrity();
      signal.throwIfAborted();
      run.ready = true;
    } catch (error) {
      if (this.active.has(id)) await this.close(id, 'static_editor_start_failed');
      else {
        await connection?.close('static_editor_start_failed');
        await pkg?.release();
      }
      throw error;
    }
  }

  private scheduleHeartbeat(id: string, run: ActivePackage): void {
    const intervalMs = Math.max(1, Math.floor(this.options.broker.activeRuntimeLeaseTtlMs / 3));
    const dueAt = (this.options.now ?? Date.now)() + intervalMs;
    run.timer = setTimeout(() => {
      const diagnostics = new EditorHeartbeatDiagnostics((this.options.now ?? Date.now)() - dueAt);
      void (async () => {
        if (this.active.get(id) !== run || run.closing) return;
        await diagnostics.measure('lease-renew', () => run.connection.renewRuntimeLease());
        if (this.active.get(id) !== run || run.closing) return;
        if (run.ready) run.canRecoverExpiredLease = true;
        this.scheduleHeartbeat(id, run);
        // Keep renewing during a slow disk check. Feature use still verifies the package independently.
        if (run.ready && !run.verifyingPackage) {
          run.verifyingPackage = true;
          await diagnostics.measure('package-verification', () => this.verifySurfacePackage(run));
          run.verifyingPackage = false;
        }
      })()
        .catch((error) => this.handleHeartbeatFailure(id, run, error, diagnostics))
        .catch(() => undefined);
    }, intervalMs);
    run.timer.unref();
  }

  private handleHeartbeatFailure(
    id: string,
    run: ActivePackage,
    error: unknown,
    diagnostics: EditorHeartbeatDiagnostics,
  ): Promise<void> {
    const observation = diagnostics.failure(error);
    if (
      !(error instanceof HostBrokerError) ||
      error.code !== 'SESSION_NOT_ACTIVE' ||
      error.sessionCloseReason !== 'runtime_lease_expired' ||
      !run.ready ||
      !run.canRecoverExpiredLease ||
      run.closing ||
      this.active.get(id) !== run ||
      this.starting.has(id)
    )
      return this.fail(id, run, observation);

    // Expiration revoked the old authority. Re-admit the same enabled installation once.
    return this.trackStart(id, (signal) =>
      this.close(id, 'runtime_lease_expired')
        .then(() => this.activate(id, signal, run))
        .catch(() => {
          if (!signal.aborted) return this.projectCrash(id, run, this.reportFailure(id, run, observation));
        }),
    );
  }

  private verifySurfacePackage(run: ActivePackage): Promise<void> {
    // Ready surfaces serve frozen Host buffers. Startup and executable workers
    // retain full byte verification; each warm use still checks the private seal.
    if (run.ready && run.package.verifyStaticIntegrity) return run.package.verifyStaticIntegrity();
    return run.package.verifyIntegrity();
  }

  private async fail(
    id: string,
    run: ActivePackage,
    observation: EditorFailureObservation = { phase: 'surface' },
  ): Promise<void> {
    if (this.active.get(id) !== run || run.closing) return;
    const pending = this.starting.get(id);
    if (pending) {
      pending.controller.abort();
      await pending.promise.catch(() => undefined);
    }
    if (this.active.get(id) !== run || run.closing) return;
    const failure = this.reportFailure(id, run, observation);
    await this.close(id, 'static_editor_runtime_failed');
    await this.projectCrash(id, run, failure);
  }

  private reportFailure(id: string, run: ActivePackage, observation: EditorFailureObservation) {
    const failure = run.failure ?? {
      ...observation,
      pluginInstanceId: id,
      lifecycleRevision: run.lifecycleRevision,
      occurredAt: (this.options.now ?? Date.now)(),
    };
    if (!run.failure) {
      run.failure = failure;
      try {
        (this.options.onFailure ?? logEditorRuntimeFailure)(failure);
      } catch {
        // A diagnostic observer must never prevent authority revocation or durable failure.
      }
    }
    return failure;
  }

  private async projectCrash(id: string, run: ActivePackage, failure: EditorRuntimeFailureReport): Promise<void> {
    await this.options.inventory.transaction(async (tx) => {
      const current = await tx.instances.get(id);
      if (
        current?.packageDigest === run.packageDigest &&
        current.lifecycleRevision === run.lifecycleRevision &&
        current.activationState === 'enabled' &&
        !this.active.has(id)
      ) {
        await tx.instances.put({
          ...current,
          runtimeState: 'crashed',
          updatedAt: (this.options.now ?? Date.now)(),
          lastRuntimeError: startFailureRecord(failure.occurredAt).record,
        });
      }
    });
  }

  private async close(id: string, reason: string): Promise<void> {
    const run = this.active.get(id);
    if (!run) return;
    run.closing ??= this.closeRun(id, run, reason);
    await run.closing;
  }

  private async closeRun(id: string, run: ActivePackage, reason: string): Promise<void> {
    run.ready = false;
    // Broker close durably revokes every bound feature before surface cleanup.
    await run.connection.close(reason);
    clearTimeout(run.timer);
    try {
      await this.options.onRevoke?.(id);
    } finally {
      try {
        await Promise.all([...run.servers.values()].map((server) => server.close()));
      } finally {
        try {
          await run.package.release();
        } finally {
          if (this.active.get(id) === run) this.active.delete(id);
        }
      }
    }
  }
}
