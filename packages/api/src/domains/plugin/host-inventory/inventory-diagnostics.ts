/**
 * Structured, privacy-neutral diagnostics for plugin inventory compatibility paths.
 *
 * Compatibility problems never abort Host startup: each one is reported as a single
 * JSON line on stderr (the state worker forwards its stderr to the API process) so it
 * stays greppable without leaking record contents. Tests may install a sink instead.
 */

const MAX_REASON_LENGTH = 256;

export interface PluginInventoryDisplayMetadataDegradedEvent {
  readonly event: 'plugin-inventory.display-metadata-degraded';
  readonly pluginId: string;
  readonly packageDigest: string;
  readonly reason: string;
}

export type PluginInventoryLegacyMigrationSource = 'legacy-json' | 'sqlite-rows';

export interface PluginInventoryLegacyDisplayMigratedEvent {
  readonly event: 'plugin-inventory.legacy-display-metadata-migrated';
  readonly source: PluginInventoryLegacyMigrationSource;
  readonly records: number;
  readonly fields: readonly string[];
}

export interface PluginInventoryLegacyDisplayMigrationFailedEvent {
  readonly event: 'plugin-inventory.legacy-display-metadata-migration-failed';
  readonly source: PluginInventoryLegacyMigrationSource;
  readonly reason: string;
  readonly packageDigest?: string;
}

export type PluginInventoryDiagnosticEvent =
  | PluginInventoryDisplayMetadataDegradedEvent
  | PluginInventoryLegacyDisplayMigratedEvent
  | PluginInventoryLegacyDisplayMigrationFailedEvent;

export type PluginInventoryDiagnosticsSink = (event: PluginInventoryDiagnosticEvent) => void;

let sink: PluginInventoryDiagnosticsSink | undefined;

/** Test seam: capture diagnostics instead of writing inventory log lines. */
export function setPluginInventoryDiagnosticsSink(next?: PluginInventoryDiagnosticsSink): void {
  sink = next;
}

/** Keep a reason on one bounded line; record contents are never included. */
export function boundedInventoryReason(reason: string, maxLength = MAX_REASON_LENGTH): string {
  const flattened = reason.replace(/\s+/gu, ' ').trim();
  return flattened.length > maxLength ? `${flattened.slice(0, maxLength - 3)}...` : flattened;
}

export function reportPluginInventoryDiagnostic(event: PluginInventoryDiagnosticEvent): void {
  const capture = sink;
  if (capture) {
    capture(event);
    return;
  }
  console.warn(JSON.stringify(event));
}
