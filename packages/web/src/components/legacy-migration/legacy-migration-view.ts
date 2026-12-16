/**
 * Pure view-model helpers for the legacy migration overlay (kept free of React so they are easy to reason about).
 */

import type { LegacyMigrationSource } from './legacy-migration-types';

/** Poll cadence while legacy data is detected. */
export const LEGACY_MIGRATION_POLL_MS = 5000;

export interface LegacyBannerView {
  mode: 'guidance' | 'success';
  activeEpoch: string;
  title: string;
  detail: string;
  /** The source the primary action acts on. */
  target: LegacyMigrationSource;
}

function sumDefined(values: ReadonlyArray<number | undefined>): number | undefined {
  let total = 0;
  let seen = false;
  for (const value of values) {
    if (value === undefined) continue;
    total += value;
    seen = true;
  }
  return seen ? total : undefined;
}

/** "3 个角色、5 条对话" style summary of the still-sealed (non-dismissed) sources. */
export function summarizeLegacyArchive(sources: readonly LegacyMigrationSource[]): string {
  const open = sources.filter((source) => !source.dismissed);
  const roles = sumDefined(open.map((source) => source.roleCount));
  const threads = sumDefined(open.map((source) => source.threadCount));
  const parts: string[] = [];
  if (roles !== undefined) parts.push(`${roles} 个角色`);
  if (threads !== undefined) parts.push(`${threads} 条对话`);
  if (parts.length > 0) return `旧版数据共 ${parts.join('、')}，只读封存，迁移前不会改动。`;
  return `已检测到 ${open.length} 个旧版数据源，只读封存，迁移前不会改动。`;
}

/** "已迁入 2 个角色、3 条对话" for the migrated sources, or undefined when no counts are known yet. */
export function legacyImportedSummary(sources: readonly LegacyMigrationSource[]): string | undefined {
  const migrated = sources.filter((source) => source.migrated);
  if (migrated.length === 0) return undefined;
  const roles = sumDefined(migrated.map((source) => source.imported.roles)) ?? 0;
  const threads = sumDefined(migrated.map((source) => source.imported.threads)) ?? 0;
  const total = sumDefined(migrated.map((source) => source.importedCount)) ?? 0;
  const parts: string[] = [];
  if (roles > 0) parts.push(`${roles} 个角色`);
  if (threads > 0) parts.push(`${threads} 条对话`);
  if (parts.length > 0) {
    const tail = total > roles + threads ? `，共 ${total} 项` : '';
    return `已迁入 ${parts.join('、')}${tail}`;
  }
  if (total > 0) return `已迁入 ${total} 项旧版数据`;
  return undefined;
}

/**
 * Decide whether the banner is visible and what it says.
 *
 * - Hidden unless `legacyStorage.detected === true` and at least one source is not dismissed.
 * - Guidance while nothing has been imported; soft success once any source reports imported counts / migrated /
 *   lastImportAt. A locally closed success banner stays closed for this page session.
 */
export function legacyBannerView(state: {
  detected: boolean;
  sources: readonly LegacyMigrationSource[];
  successClosed: boolean;
  activeEpoch: string;
}): LegacyBannerView | null {
  if (!state.detected) return null;
  const open = state.sources.filter((source) => !source.dismissed);
  if (open.length === 0) return null;

  const migrated = state.sources.filter((source) => source.migrated);
  if (migrated.length > 0) {
    if (state.successClosed) return null;
    const target = open.find((source) => source.migrated) ?? open[0];
    const imported = legacyImportedSummary(migrated);
    return {
      mode: 'success',
      activeEpoch: state.activeEpoch,
      title: '旧版数据已迁入新数据空间',
      detail: `${imported ?? '迁移已完成'}；旧版封存仍然保留。`,
      target,
    };
  }

  return {
    mode: 'guidance',
    activeEpoch: state.activeEpoch,
    title: `已启用全新数据空间（Epoch v${state.activeEpoch}），原有历史数据已安全封存（0 改动）`,
    detail: summarizeLegacyArchive(state.sources),
    target: open[0],
  };
}

/** Local `YYYY-MM-DD HH:mm` for a finite epoch-millis timestamp; undefined when not renderable. */
export function formatLegacyTimestamp(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
