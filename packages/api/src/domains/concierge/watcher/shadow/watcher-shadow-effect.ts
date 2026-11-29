import { AsyncLocalStorage } from 'node:async_hooks';

export class WatcherShadowSealed extends Error {
  constructor(readonly caseId?: string) {
    super('watcher_shadow_sealed');
  }
}
export class WatcherShadowInactive extends Error {
  constructor() {
    super('watcher_round_inactive');
  }
}

/** Capture did not acknowledge its result. This stops the round; it does not prove a sealed case. */
export class WatcherShadowUnverified extends Error {
  constructor(
    cause: unknown,
    readonly caseId?: string,
  ) {
    super('watcher_round_unverified', { cause });
  }
}

const effects = new AsyncLocalStorage<{ before: () => Promise<void>; admitted: boolean }>();
/** Only authenticated watcher route wrappers install this scope. Ordinary writers are no-ops. */
export function withWatcherShadowEffect<T>(before: () => Promise<void>, run: () => Promise<T>): Promise<T> {
  return effects.run({ before, admitted: false }, run);
}
/** Call after the original domain validation, immediately before the first external write. */
export async function beforeWatcherShadowEffect(): Promise<void> {
  const scope = effects.getStore();
  if (!scope || scope.admitted) return;
  await scope.before();
  scope.admitted = true;
}

export function watcherShadowEffectPending(): boolean {
  const scope = effects.getStore();
  return Boolean(scope && !scope.admitted);
}
