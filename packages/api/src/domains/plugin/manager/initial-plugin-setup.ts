import { setTimeout as delay } from 'node:timers/promises';
import type { InitialPluginFailure, InitialPluginProgress } from './initial-plugin-installation.js';

export interface InitialPluginSetupSnapshot {
  readonly status: 'idle' | 'running' | 'complete' | 'partial' | 'failed';
  readonly total: number;
  readonly completed: number;
  readonly pending: number;
  readonly failed: readonly { pluginId: string; reason: InitialPluginFailure }[];
  readonly usingBundledCatalog?: boolean;
  readonly lastAttemptAt: number | null;
}

export function createInitialPluginSetup(options: {
  readonly signal: AbortSignal;
  readonly run: (progress: InitialPluginProgress) => Promise<void>;
  readonly onFailure: (error: unknown) => void;
  readonly retryDelays?: readonly number[];
  /** Already-installed plugins resume outside the first-install plan. */
  readonly pendingRestartResume?: (pluginId: string) => Promise<void> | undefined;
}) {
  const delays = options.retryDelays ?? [10_000, 30_000, 90_000];
  const completed = new Set<string>();
  const pending = new Set<string>();
  const pluginSettlements = new Map<string, { promise: Promise<void>; resolve: () => void }>();
  const failures = new Map<string, InitialPluginFailure>();
  let status: InitialPluginSetupSnapshot['status'] = 'idle';
  let usingBundledCatalog = false;
  let lastAttemptAt: number | null = null;
  let timer: NodeJS.Timeout | undefined;
  let active: Promise<void> | undefined;

  const snapshot = (): InitialPluginSetupSnapshot => ({
    status,
    total: completed.size + pending.size + failures.size,
    completed: completed.size,
    pending: pending.size,
    failed: Array.from(failures, ([pluginId, reason]) => ({ pluginId, reason })),
    ...(usingBundledCatalog ? { usingBundledCatalog } : {}),
    lastAttemptAt,
  });

  function clearRetry() {
    clearTimeout(timer);
    timer = undefined;
  }
  options.signal.addEventListener('abort', clearRetry, { once: true });

  function settlePlugin(pluginId: string) {
    pluginSettlements.get(pluginId)?.resolve();
    pluginSettlements.delete(pluginId);
  }

  function start(attempt: number) {
    if (options.signal.aborted || active || status === 'complete') return;
    clearRetry();
    status = 'running';
    lastAttemptAt = Date.now();
    pending.clear();
    const retryIds = [...failures.keys()];
    failures.clear();
    usingBundledCatalog = false;
    const progress: InitialPluginProgress = {
      retryIds,
      useBundledCatalog() {
        usingBundledCatalog = true;
      },
      planned(pluginIds) {
        for (const pluginId of pluginIds) {
          if (completed.has(pluginId) || pending.has(pluginId)) continue;
          pending.add(pluginId);
          let resolve!: () => void;
          const promise = new Promise<void>((settled) => {
            resolve = settled;
          });
          pluginSettlements.set(pluginId, { promise, resolve });
        }
      },
      completed(pluginId) {
        pending.delete(pluginId);
        failures.delete(pluginId);
        completed.add(pluginId);
        settlePlugin(pluginId);
      },
      failed(pluginId, reason) {
        pending.delete(pluginId);
        completed.delete(pluginId);
        failures.set(pluginId, reason);
        settlePlugin(pluginId);
      },
    };
    active = Promise.resolve()
      .then(() => options.run(progress))
      .then(
        () => failures.size > 0,
        (error: unknown) => {
          if (!options.signal.aborted) options.onFailure(error);
          return true;
        },
      )
      .then((failed) => {
        if (options.signal.aborted) return;
        status = failed ? (completed.size ? 'partial' : 'failed') : 'complete';
        const delay = delays[attempt];
        if (failed && delay !== undefined) timer = setTimeout(() => start(attempt + 1), delay).unref();
      })
      .finally(() => {
        active = undefined;
        for (const pluginId of pluginSettlements.keys()) settlePlugin(pluginId);
      });
  }

  return {
    snapshot,
    retry() {
      start(0);
      return snapshot();
    },
    async waitForActive() {
      await active;
    },
    isPluginPending(pluginId: string) {
      return pluginSettlements.has(pluginId) || options.pendingRestartResume?.(pluginId) !== undefined;
    },
    async waitForPlugin(pluginId: string, timeoutMs = 15_000) {
      const install = pluginSettlements.get(pluginId)?.promise;
      const resume = options.pendingRestartResume?.(pluginId);
      if (!install && !resume) return;
      await Promise.race([Promise.all([install, resume]), delay(timeoutMs, undefined, { ref: false })]);
    },
  };
}
