/**
 * Small shared store for the legacy migration overlay.
 *
 * `LegacyMigrationBanner` and `LegacyArchiveCard` mount as independent siblings in `PdlAppHost` (same pattern as
 * the boot status banner), so they share one module-level snapshot instead of a provider: one boot-status read,
 * one source list, one polling loop, and instant cross-component sync when a source is dismissed or migrated.
 *
 * The store is advisory: every request failure leaves the UI hidden or keeps the last good snapshot. Nothing here
 * touches `window` at module scope, so importing it during SSR or in plain Node tests is safe.
 */

import { useSyncExternalStore } from 'react';
import { pushThreadRouteWithHistory } from '@/components/ThreadSidebar/thread-navigation';
import {
  fetchLegacyBootStatus,
  fetchLegacySources,
  type LegacyScanOutcome,
  dismissLegacySource as postDismissLegacySource,
  scanLegacySource as postScanLegacySource,
  startLegacySession,
} from './legacy-migration-api';
import type { LegacyMigrationSource, LegacyStorageStatus } from './legacy-migration-types';

export interface LegacyMigrationSnapshot {
  /** At least one `/api/boot/status` read succeeded this page load. */
  bootLoaded: boolean;
  activeEpoch: string;
  detected: boolean;
  sources: LegacyMigrationSource[];
  panelOpen: boolean;
  /** The success banner was closed locally; it stays closed for this page session. */
  successClosed: boolean;
}

export type LegacyMigrationActionOutcome = { ok: true } | { ok: false; error: string };

const INITIAL: LegacyMigrationSnapshot = {
  bootLoaded: false,
  activeEpoch: '1',
  detected: false,
  sources: [],
  panelOpen: false,
  successClosed: false,
};

let snapshot: LegacyMigrationSnapshot = INITIAL;
const listeners = new Set<() => void>();
/** Dismissals already accepted by the API; keeps an in-flight older poll from re-showing a dismissed source. */
const locallyDismissed = new Set<string>();
let bootPromise: Promise<LegacyStorageStatus | null> | null = null;
let bootRequested = false;
let sourcesPromise: Promise<void> | null = null;

function publish(next: LegacyMigrationSnapshot): void {
  snapshot = next;
  for (const listener of [...listeners]) listener();
}

function withLocalDismissals(sources: LegacyMigrationSource[]): LegacyMigrationSource[] {
  if (locallyDismissed.size === 0) return sources;
  return sources.map((source) =>
    !source.dismissed && locallyDismissed.has(source.id) ? { ...source, dismissed: true } : source,
  );
}

export function subscribeLegacyMigration(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getLegacyMigrationSnapshot(): LegacyMigrationSnapshot {
  return snapshot;
}

/** Initial snapshot for the server render (the same object as the first client snapshot). */
export function getLegacyMigrationServerSnapshot(): LegacyMigrationSnapshot {
  return INITIAL;
}

export function useLegacyMigration(): LegacyMigrationSnapshot {
  return useSyncExternalStore(subscribeLegacyMigration, getLegacyMigrationSnapshot, getLegacyMigrationServerSnapshot);
}

/**
 * Read `GET /api/boot/status` once per page load and adopt its optional `legacyStorage` block. A failed or
 * absent block keeps the overlay hidden; it never retries in a loop. Resolves with the adopted block (or null
 * when the API is unavailable / the response has no `legacyStorage`); callers only poll sources when
 * `status.detected === true`, so nothing else can make the overlay appear without boot status saying so.
 */
export function loadLegacyBootStatus(): Promise<LegacyStorageStatus | null> {
  if (bootPromise !== null) return bootPromise;
  if (bootRequested) {
    return Promise.resolve({
      activeEpoch: snapshot.activeEpoch,
      detected: snapshot.detected,
      sources: snapshot.sources,
    });
  }
  bootPromise = (async (): Promise<LegacyStorageStatus | null> => {
    const status = await fetchLegacyBootStatus();
    if (status === null) return null;
    bootRequested = true;
    publish({
      ...snapshot,
      bootLoaded: true,
      activeEpoch: status.activeEpoch,
      detected: status.detected,
      sources: withLocalDismissals(status.sources),
    });
    return status;
  })().finally(() => {
    bootPromise = null;
  });
  return bootPromise;
}

/**
 * Refresh the source list + import counters from `GET /api/legacy-migration/sources`. A 404/401/network failure
 * keeps whatever the boot status reported (if anything) and returns quietly. In-flight calls are coalesced.
 */
export function refreshLegacySources(): Promise<void> {
  if (sourcesPromise !== null) return sourcesPromise;
  sourcesPromise = (async () => {
    const result = await fetchLegacySources();
    if (result === null) return;
    const current = snapshot;
    publish({
      ...current,
      activeEpoch: result.activeEpoch ?? current.activeEpoch,
      // Boot status is the gate: a sources response alone never makes the overlay appear.
      detected: current.bootLoaded ? (result.detected ?? current.detected) : current.detected,
      sources: withLocalDismissals(result.sources),
    });
  })().finally(() => {
    sourcesPromise = null;
  });
  return sourcesPromise;
}

/**
 * Ask the default assistant to start a migration session and open the thread it created. The API already
 * dispatched the first prompt, so the UI only navigates. Navigation uses the app's thread-route helper
 * (`pushState` + `catcafe:thread-route-change`, with a full-page fallback outside chat routes), the same way
 * the sidebar opens a thread, so `PdlAppHost` swaps the conversation without a page reload.
 */
export async function beginLegacyMigration(sourceId: string): Promise<LegacyMigrationActionOutcome> {
  const result = await startLegacySession(sourceId);
  if (!result.ok) return { ok: false, error: result.error };
  if (typeof window !== 'undefined') pushThreadRouteWithHistory(result.threadId, window);
  return { ok: true };
}

/** `稍后处理`: persist the dismissal, then hide the source from the banner (the archive card stays available). */
export async function dismissLegacySource(sourceId: string): Promise<LegacyMigrationActionOutcome> {
  const result = await postDismissLegacySource(sourceId);
  if (!result.ok) return { ok: false, error: result.error };
  locallyDismissed.add(sourceId);
  publish({
    ...snapshot,
    sources: snapshot.sources.map((source) =>
      source.id === sourceId && !source.dismissed ? { ...source, dismissed: true } : source,
    ),
  });
  return { ok: true };
}

export function scanLegacySource(sourceId: string): Promise<LegacyScanOutcome> {
  return postScanLegacySource(sourceId);
}

export function openLegacyMigrationPanel(): void {
  if (snapshot.panelOpen) return;
  publish({ ...snapshot, panelOpen: true });
}

export function closeLegacyMigrationPanel(): void {
  if (!snapshot.panelOpen) return;
  publish({ ...snapshot, panelOpen: false });
}

/** Close the soft success banner for this page session (does not dismiss the source). */
export function closeLegacySuccessBanner(): void {
  if (snapshot.successClosed) return;
  publish({ ...snapshot, successClosed: true });
}

/** Test seam: forget all module state. Call only with no mounted overlay components. */
export function resetLegacyMigrationForTests(): void {
  snapshot = { ...INITIAL, sources: [] };
  listeners.clear();
  locallyDismissed.clear();
  bootPromise = null;
  bootRequested = false;
  sourcesPromise = null;
}
