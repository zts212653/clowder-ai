/**
 * Pure readers + view-model tests for the legacy migration overlay: tolerant handling of the documented API
 * shapes (`importedCount`, `imported.{roles,threads,...}`, `migrated`, `lastImportAt`) and malformed payloads.
 */
import { describe, expect, it } from 'vitest';
import {
  parseLegacyBootStatus,
  parseLegacyMigrationSource,
  parseLegacyScanResult,
  parseLegacySourcesPayload,
  parseLegacyStorageStatus,
} from '../legacy-migration-types';
import {
  formatLegacyTimestamp,
  legacyBannerView,
  legacyImportedSummary,
  summarizeLegacyArchive,
} from '../legacy-migration-view';

const BASE = {
  id: 'legacy-a',
  epoch: '1',
  dismissed: false,
  roleCount: 3,
  threadCount: 5,
  lastModifiedAt: 1_700_000_000_000,
};

describe('legacy migration tolerant readers', () => {
  it('returns null from boot status when legacyStorage is absent or malformed', () => {
    expect(parseLegacyBootStatus(null)).toBeNull();
    expect(parseLegacyBootStatus({ status: 'ok' })).toBeNull();
    expect(parseLegacyBootStatus({ status: 'ok', legacyStorage: 'nope' })).toBeNull();
  });

  it('reads a boot status legacyStorage block and drops unidentifiable sources individually', () => {
    const parsed = parseLegacyBootStatus({
      status: 'ok',
      legacyStorage: {
        activeEpoch: 2,
        detected: true,
        sources: [BASE, { epoch: '1' }, 'broken', { id: 'legacy-b', epoch: 1, dismissed: true, roleCount: '7' }],
      },
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.activeEpoch).toBe('2');
    expect(parsed?.detected).toBe(true);
    expect(parsed?.sources).toHaveLength(2);
    expect(parsed?.sources[0]).toMatchObject({
      id: 'legacy-a',
      epoch: '1',
      dismissed: false,
      roleCount: 3,
      threadCount: 5,
    });
    expect(parsed?.sources[1]).toMatchObject({ id: 'legacy-b', epoch: '1', dismissed: true, roleCount: 7 });
  });

  it('infers detected from non-empty sources when the flag is missing and keeps an empty list hidden', () => {
    expect(parseLegacyStorageStatus({ activeEpoch: '2', sources: [BASE] })?.detected).toBe(true);
    expect(parseLegacyStorageStatus({ activeEpoch: '2', detected: false, sources: [BASE] })?.detected).toBe(false);
    expect(parseLegacyStorageStatus({ activeEpoch: '2', detected: true, sources: [] })?.sources).toEqual([]);
  });

  it('treats importedCount > 0, imported totals, migrated and lastImportAt as migrated', () => {
    expect(parseLegacyMigrationSource({ ...BASE, importedCount: 4 })?.migrated).toBe(true);
    expect(parseLegacyMigrationSource({ ...BASE, importedCount: 0 })?.migrated).toBe(false);

    const withTotals = parseLegacyMigrationSource({
      ...BASE,
      imported: { roles: 2, threads: 3, messages: 10, memories: 1, phrases: 0, attachments: 2, total: 18 },
    });
    expect(withTotals?.migrated).toBe(true);
    expect(withTotals?.importedCount).toBe(18);
    expect(withTotals?.imported).toMatchObject({ roles: 2, threads: 3, messages: 10, total: 18 });

    const withMigratedFlag = parseLegacyMigrationSource({ ...BASE, migrated: true });
    expect(withMigratedFlag?.migrated).toBe(true);
    expect(withMigratedFlag?.importedCount).toBe(0);

    const withLastImportAt = parseLegacyMigrationSource({ ...BASE, lastImportAt: 1_700_000_100_000 });
    expect(withLastImportAt?.migrated).toBe(true);
    expect(withLastImportAt?.lastImportAt).toBe(1_700_000_100_000);

    const withIsoDate = parseLegacyMigrationSource({ ...BASE, lastImportAt: '2023-11-15T06:13:20.000Z' });
    expect(withIsoDate?.migrated).toBe(true);
    expect(withIsoDate?.lastImportAt).toBe(Date.parse('2023-11-15T06:13:20.000Z'));

    // A legacy state snapshot embedded under imported.lastImportAt still counts.
    const withNestedLastImport = parseLegacyMigrationSource({
      ...BASE,
      imported: { roles: 1, threads: 0, total: 1, lastImportAt: 1_700_000_100_000 },
    });
    expect(withNestedLastImport?.migrated).toBe(true);
    expect(withNestedLastImport?.importedCount).toBe(1);
    expect(withNestedLastImport?.lastImportAt).toBe(1_700_000_100_000);

    // Zeroed counters alone do not mark a source migrated.
    expect(
      parseLegacyMigrationSource({ ...BASE, importedCount: 0, imported: { roles: 0, threads: 0, total: 0 } })?.migrated,
    ).toBe(false);
  });

  it('derives role/thread counts from inventories or arrays when explicit counts are absent', () => {
    const fromInventory = parseLegacyMigrationSource({
      id: 'legacy-a',
      inventory: { roles: [{ name: 'a' }, { name: 'b' }], threads: { count: 4 } },
    });
    expect(fromInventory?.roleCount).toBe(2);
    expect(fromInventory?.threadCount).toBe(4);

    const fromArrays = parseLegacyMigrationSource({ id: 'legacy-a', roles: ['a', 'b', 'c'], threads: [] });
    expect(fromArrays?.roleCount).toBe(3);
    expect(fromArrays?.threadCount).toBe(0);
  });

  it('reads the sources endpoint shape and rejects responses without a sources array', () => {
    expect(parseLegacySourcesPayload(null)).toBeNull();
    expect(parseLegacySourcesPayload({ activeEpoch: '2' })).toBeNull();
    const parsed = parseLegacySourcesPayload({
      activeEpoch: '2',
      detected: true,
      sources: [{ ...BASE, importedCount: 4 }],
    });
    expect(parsed).toEqual({
      activeEpoch: '2',
      detected: true,
      sources: [expect.objectContaining({ id: 'legacy-a', importedCount: 4, migrated: true })],
    });
    // `detected` is optional on this endpoint: keep it undefined rather than inventing false.
    const minimal = parseLegacySourcesPayload({ sources: [BASE] });
    expect(minimal?.detected).toBeUndefined();
    expect(minimal?.activeEpoch).toBeUndefined();
    expect(minimal?.sources).toHaveLength(1);
  });

  it('reads a scan result with role/model suggestions, threads, diagnostics and excluded inventory', () => {
    const parsed = parseLegacyScanResult({
      generatedAt: 1_700_000_200_000,
      activeEpoch: '2',
      availableModels: ['claude-sonnet'],
      sources: [
        {
          id: 'legacy-a',
          epoch: '1',
          roles: [
            {
              legacyId: 'old-1',
              name: '橘猫',
              legacyModel: 'claude-2.1',
              recommendedModel: 'claude-sonnet',
              mappingReason: '旧模型已下线',
              modelAvailable: false,
            },
            '布偶',
            { legacyModel: 'without-a-name' },
          ],
          threads: [
            { id: 't1', title: '旧版聊天一', messageCount: 4 },
            { id: 't2', title: '旧版聊天二', messages: [{}, {}] },
          ],
          diagnostics: { warnings: ['有一条草稿无法解析'], skippedRecords: [{ kind: 'message', id: 'm-broken' }] },
          excluded: ['旧插件库存', { label: '运行态锁' }, '旧日志', 42],
        },
      ],
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.availableModels).toEqual(['claude-sonnet']);
    const source = parsed?.sources[0];
    expect(source?.roleCount).toBe(3);
    expect(source?.roles).toEqual([
      {
        name: '橘猫',
        legacyModel: 'claude-2.1',
        recommendedModel: 'claude-sonnet',
        mappingReason: '旧模型已下线',
        modelAvailable: false,
      },
      { name: '布偶' },
    ]);
    expect(source?.threadCount).toBe(2);
    expect(source?.threads).toEqual([
      { title: '旧版聊天一', messageCount: 4 },
      { title: '旧版聊天二', messageCount: 2 },
    ]);
    expect(source?.excluded).toEqual(['旧插件库存', '运行态锁', '旧日志']);
    expect(source?.warnings).toEqual(['有一条草稿无法解析']);
    expect(source?.skippedRecords).toBe(1);
  });

  it('tolerates scan bodies that only carry counts and empty/unknown payloads', () => {
    const countOnly = parseLegacyScanResult(
      { sources: [{ id: 'legacy-a', roles: 3, threads: 5, diagnostics: { skippedRecords: 2 } }] },
      'legacy-a',
    );
    expect(countOnly?.sources[0]).toMatchObject({
      sourceId: 'legacy-a',
      roleCount: 3,
      threadCount: 5,
      skippedRecords: 2,
    });
    expect(countOnly?.sources[0].roles).toEqual([]);
    expect(countOnly?.sources[0].threads).toEqual([]);

    const single = parseLegacyScanResult({ roles: ['橘猫'], threads: ['旧版聊天'] }, 'legacy-a');
    expect(single?.sources[0]).toMatchObject({ sourceId: 'legacy-a', roleCount: 1, threadCount: 1 });

    expect(parseLegacyScanResult(null)).toBeNull();
    expect(parseLegacyScanResult({ sources: [] })).toBeNull();
    expect(parseLegacyScanResult({ foo: 'bar' })).toBeNull();
  });
});

describe('legacy migration view model', () => {
  const open = {
    ...BASE,
    imported: { roles: 0, threads: 0, messages: 0, memories: 0, phrases: 0, attachments: 0, total: 0 },
    importedCount: 0,
    migrated: false,
  };
  const imported = {
    ...open,
    imported: { roles: 2, threads: 2, messages: 9, memories: 0, phrases: 0, attachments: 0, total: 4 },
    importedCount: 4,
    migrated: true,
    lastImportAt: 1_700_000_100_000,
  };

  it('is hidden when not detected, when nothing is known, or when every source is dismissed', () => {
    expect(legacyBannerView({ detected: false, sources: [open], successClosed: false, activeEpoch: '2' })).toBeNull();
    expect(legacyBannerView({ detected: true, sources: [], successClosed: false, activeEpoch: '2' })).toBeNull();
    expect(
      legacyBannerView({
        detected: true,
        sources: [{ ...open, dismissed: true }],
        successClosed: false,
        activeEpoch: '2',
      }),
    ).toBeNull();
  });

  it('shows guidance copy with the Epoch and summarized role/thread counts', () => {
    const view = legacyBannerView({
      detected: true,
      sources: [open, { ...open, id: 'legacy-b', roleCount: 2, threadCount: 1, dismissed: false }],
      successClosed: false,
      activeEpoch: '3',
    });
    expect(view?.mode).toBe('guidance');
    expect(view?.title).toBe('已启用全新数据空间（Epoch v3），原有历史数据已安全封存（0 改动）');
    expect(view?.detail).toBe('旧版数据共 5 个角色、6 条对话，只读封存，迁移前不会改动。');
    expect(view?.target.id).toBe('legacy-a');
    expect(
      legacyBannerView({
        detected: true,
        sources: [{ ...open, roleCount: undefined, threadCount: undefined }],
        successClosed: false,
        activeEpoch: '2',
      })?.detail,
    ).toContain('已检测到 1 个旧版数据源');
  });

  it('switches to soft success with imported totals and targets an open source', () => {
    const view = legacyBannerView({ detected: true, sources: [imported], successClosed: false, activeEpoch: '2' });
    expect(view?.mode).toBe('success');
    expect(view?.title).toBe('旧版数据已迁入新数据空间');
    expect(view?.detail).toBe('已迁入 2 个角色、2 条对话；旧版封存仍然保留。');
    expect(view?.target.id).toBe('legacy-a');

    // migrated flag / lastImportAt without counts still flips to success, with a generic detail.
    const flagOnly = { ...open, migrated: true };
    expect(
      legacyBannerView({ detected: true, sources: [flagOnly], successClosed: false, activeEpoch: '2' })?.detail,
    ).toBe('迁移已完成；旧版封存仍然保留。');
    // Closing the success banner hides it.
    expect(legacyBannerView({ detected: true, sources: [imported], successClosed: true, activeEpoch: '2' })).toBeNull();
  });

  it('summarizes imported totals across sources and formats timestamps', () => {
    expect(legacyImportedSummary([imported])).toBe('已迁入 2 个角色、2 条对话');
    expect(legacyImportedSummary([{ ...open, importedCount: 7, migrated: true }])).toBe('已迁入 7 项旧版数据');
    expect(legacyImportedSummary([open])).toBeUndefined();
    expect(summarizeLegacyArchive([open])).toBe('旧版数据共 3 个角色、5 条对话，只读封存，迁移前不会改动。');
    expect(formatLegacyTimestamp(1_700_000_000_000)).toMatch(/^2023-11-(14|15) \d{2}:\d{2}$/);
    expect(formatLegacyTimestamp(undefined)).toBeUndefined();
    expect(formatLegacyTimestamp(0)).toBeUndefined();
    expect(formatLegacyTimestamp(Number.NaN)).toBeUndefined();
  });
});
