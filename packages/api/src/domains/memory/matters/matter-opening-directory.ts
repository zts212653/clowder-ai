import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { CatId, MatterCatalog, MatterCatalogItem } from '@cat-cafe/shared';
import { createModuleLogger } from '../../../infrastructure/logger.js';
import { estimateTokens } from '../../../utils/token-counter.js';
import { ContextSourceWorkBudget } from '../cue/ContextSourceWorkBudget.js';
import { readStopReason } from '../read-stop-diagnostics.js';
import { matterCatalogCursor } from './matter-catalog-cursor.js';
import {
  type OpeningDirectoryService,
  rememberOpeningSnapshot,
  restoreOpeningSnapshot,
} from './matter-opening-snapshot.js';
import { emptyMatterStorageReads, type MatterCatalogReadStats } from './matter-projection-session.js';
import { PRE_ACTION_MEMORY_REMINDER } from './pre-action-reminder.js';

const budget = { encoding: 'o200k_base', summaryTokensPerPage: 1024, directoryTokens: 3072 } as const;
const directoryWorkBudgetMs = 1500;
const log = createModuleLogger('matter-opening-directory');
const OPENING_NOTEBOOK_LINE =
  '这是全家共用的记事本：接手时先看相关的页；刚定下或改了、以后还用得上的事，记一句并连回这条对话（cat_cafe_remember 选 matter）。标题和归纳是路标，不授执行权；用前打开原页，核原话、适用范围和版本。';
const OPENING_READ_PATH_LINE =
  '打开原页：把条目的 readRef 交给 cat_cafe_read_memory。没列出的页：cat_cafe_search_evidence 带 query 找；不带 query 是本目录，续页把 nextCursor 原样作 matterCursor。';
const UNAVAILABLE_BODY =
  '当前目录不可用；需要时调用 cat_cafe_search_evidence（不带 query）重读。目录失败不阻挡本轮工作。';

function renderUnavailable(includePreActionReminder: boolean): string {
  const line = includePreActionReminder ? `${PRE_ACTION_MEMORY_REMINDER}${UNAVAILABLE_BODY}` : UNAVAILABLE_BODY;
  return `[事情目录]\n${line}\n[/事情目录]`;
}
type OpeningItem = Pick<
  MatterCatalogItem,
  'matterId' | 'title' | 'revision' | 'entryCount' | 'summaryStatus' | 'descriptionAuthor' | 'descriptionAuthorRole'
> & {
  threadSource?: '含本线程来源';
  contextHint?: string;
};
/**
 * F296: what the provider must still be shown of one directory snapshot.
 * `presentedItemKeys` lists `matterId@revision` entries already delivered in the
 * current proven context epoch; `undefined` means none can be proven (cold).
 */
export interface MatterOpeningDirectorySnapshot {
  readonly unavailable: boolean;
  readonly preActionReminderIncluded: boolean;
  /** One per listed page: `key` = `matterId@revision`, `version` = digest of its rendered entry. */
  readonly entries: readonly { readonly key: string; readonly version: string }[];
  render(presentedItemKeys?: ReadonlySet<string>): string;
}

export function matterOpeningItemKey(item: Pick<OpeningItem, 'matterId' | 'revision'>): string {
  return `${item.matterId}@${item.revision}`;
}

function render(
  items: OpeningItem[],
  nextCursor?: string,
  ageSeconds?: number,
  discardedCount = 0,
  unchangedCount = 0,
  includePreActionReminder = false,
): string {
  const groups = [
    { label: '含本线程出处的事情', items: items.filter((item) => item.threadSource) },
    { label: '其他线程最近更新的事情', items: items.filter((item) => !item.threadSource) },
  ].map((group) => ({
    label: group.label,
    count: group.items.length,
    items: group.items.map((item) => ({
      ...item,
      readRef: { kind: 'matter', matterId: item.matterId, expectedRevision: item.revision },
      ...(item.contextHint
        ? {
            contextHintLabel: `猫的归纳（r${item.revision}；作者：${item.descriptionAuthorRole === 'watcher' ? '守望猫' : item.descriptionAuthor?.kind === 'agent' ? item.descriptionAuthor.catId : item.descriptionAuthor?.kind === 'user' ? '用户' : '未知'}）`,
          }
        : { readHint: '归纳未附；按ID读取' }),
    })),
  }));
  const openingLine1 = includePreActionReminder
    ? `${PRE_ACTION_MEMORY_REMINDER}${OPENING_NOTEBOOK_LINE}`
    : OPENING_NOTEBOOK_LINE;
  return [
    '[事情目录]',
    openingLine1,
    OPENING_READ_PATH_LINE,
    ...(ageSeconds === undefined
      ? []
      : [`缓存目录：${ageSeconds} 秒前读取的目录范围；条目已重新核验当前读权、版本与来源状态。`]),
    ...(ageSeconds !== undefined && discardedCount > 0
      ? [
          `本次省略 ${discardedCount} 条已变化或不可读的旧条目；完整目录用 cat_cafe_search_evidence（不带 query）从头读取。`,
        ]
      : []),
    // F296: entries already shown in this context generation are not repeated;
    // the opening lines above stay so the read path remains visible every turn.
    ...(unchangedCount > 0
      ? [
          `本代上下文已列过、未变化的 ${unchangedCount} 条不再重复；要再看用 cat_cafe_search_evidence（不带 query）读本目录。`,
        ]
      : []),
    ...(unchangedCount > 0 && items.length === 0 && !nextCursor
      ? []
      : [JSON.stringify({ budget, groups, ...(nextCursor ? { nextCursor } : {}) })]),
    '[/事情目录]',
  ].join('\n');
}

export async function matterOpeningDirectory(
  service: OpeningDirectoryService,
  userId: string,
  catId: CatId,
  threadId?: string,
  diagnostics: {
    invocationId?: string;
    logger?: Pick<typeof log, 'warn'> & Partial<Pick<typeof log, 'info'>>;
    includePreActionReminder?: boolean;
  } = {},
): Promise<string> {
  return (await matterOpeningDirectorySnapshot(service, userId, catId, threadId, diagnostics)).render();
}

function makeUnavailableSnapshot(includePreActionReminder: boolean): MatterOpeningDirectorySnapshot {
  const text = renderUnavailable(includePreActionReminder);
  return Object.freeze({
    unavailable: true,
    preActionReminderIncluded: includePreActionReminder,
    entries: Object.freeze([]),
    render: () => text,
  });
}

export async function matterOpeningDirectorySnapshot(
  service: OpeningDirectoryService,
  userId: string,
  catId: CatId,
  threadId?: string,
  diagnostics: {
    invocationId?: string;
    logger?: Pick<typeof log, 'warn'> & Partial<Pick<typeof log, 'info'>>;
    includePreActionReminder?: boolean;
  } = {},
): Promise<MatterOpeningDirectorySnapshot> {
  const includePreActionReminder = diagnostics.includePreActionReminder === true;
  const actor = { userId, viewer: { type: 'cat' as const, catId } };
  const options = { threadId };
  let catalog: MatterCatalog;
  let readStats: MatterCatalogReadStats | undefined;
  let snapshotSavedAt: number | undefined;
  let snapshotElapsedMs: number | undefined;
  let discardedCount = 0;
  const started = performance.now();
  const eventLoopStarted = performance.eventLoopUtilization();
  try {
    catalog = await new ContextSourceWorkBudget(directoryWorkBudgetMs).run((signal) =>
      service.catalog(actor, {
        ...options,
        limit: 12,
        signal,
        onReadStats: (stats) => {
          readStats = stats;
        },
      }),
    );
  } catch (err) {
    (diagnostics.logger ?? log).warn(
      {
        err,
        stopReason: readStopReason(err, undefined, 'reader_rejected'),
        invocationId: diagnostics.invocationId,
        threadId,
        catId,
        elapsedMs: Math.round(performance.now() - started),
        budgetMs: directoryWorkBudgetMs,
        eventLoop: performance.eventLoopUtilization(eventLoopStarted),
      },
      '[F332] Opening matter directory unavailable',
    );
    const restoreStarted = performance.now();
    try {
      const snapshot = await new ContextSourceWorkBudget(directoryWorkBudgetMs).run((signal) =>
        restoreOpeningSnapshot(service, actor, threadId, signal),
      );
      if (!snapshot) return makeUnavailableSnapshot(includePreActionReminder);
      catalog = snapshot.catalog;
      snapshotSavedAt = snapshot.savedAt;
      snapshotElapsedMs = Math.round(performance.now() - restoreStarted);
      discardedCount = snapshot.discardedCount;
      readStats = snapshot.readStats;
    } catch (err) {
      (diagnostics.logger ?? log).warn(
        {
          err,
          stopReason: readStopReason(err, undefined, 'reader_rejected'),
          invocationId: diagnostics.invocationId,
          threadId,
          catId,
          budgetMs: directoryWorkBudgetMs,
        },
        '[F332] Opening matter directory cache revalidation unavailable',
      );
      return makeUnavailableSnapshot(includePreActionReminder);
    }
  }
  const ageSeconds =
    snapshotSavedAt === undefined ? undefined : Math.max(0, Math.floor((Date.now() - snapshotSavedAt) / 1000));
  const pages = catalog.items.filter((item): item is MatterCatalogItem => !('unavailable' in item));
  const items: OpeningItem[] = [];
  let nextCursor = catalog.nextCursor;
  for (const [index, page] of pages.entries()) {
    const item: OpeningItem = {
      matterId: page.matterId,
      title: page.title,
      revision: page.revision,
      entryCount: page.entryCount,
      ...(page.descriptionAuthorRole === 'watcher'
        ? {
            descriptionAuthor: { kind: 'system' as const, service: 'watcher-panel' },
            descriptionAuthorRole: 'watcher' as const,
          }
        : page.descriptionAuthor
          ? { descriptionAuthor: page.descriptionAuthor }
          : {}),
      ...(page.hasThreadSource ? { threadSource: '含本线程来源' } : {}),
      ...(page.summaryStatus ? { summaryStatus: page.summaryStatus } : {}),
    };
    const continuation =
      index < pages.length - 1 || catalog.nextCursor
        ? matterCatalogCursor(actor, options, {
            matterId: page.matterId,
            updatedAt: page.updatedAt,
            related: page.hasThreadSource === true,
          })
        : undefined;
    if (
      estimateTokens(render([...items, item], continuation, ageSeconds, discardedCount, 0, includePreActionReminder)) >
      budget.directoryTokens
    )
      break;
    items.push(item);
    nextCursor = continuation;
  }
  // Enrich only after reserving the entire visible directory and its real continuation pointer.
  for (const [index, item] of items.entries()) {
    const page = pages[index]!;
    if (!page.hasThreadSource || page.summaryStatus || !page.description.trim()) continue;
    if (estimateTokens(page.description) > budget.summaryTokensPerPage) continue;
    item.contextHint = page.description;
    if (
      estimateTokens(render(items, nextCursor, ageSeconds, discardedCount, 0, includePreActionReminder)) >
      budget.directoryTokens
    )
      delete item.contextHint;
  }
  const text = render(items, nextCursor, ageSeconds, discardedCount, 0, includePreActionReminder);
  const entries = Object.freeze(
    items.map((item) => ({
      key: matterOpeningItemKey(item),
      version: `sha256:${createHash('sha256').update(JSON.stringify(item)).digest('hex').slice(0, 32)}`,
    })),
  );
  const activeEntryCount = readStats?.activeEntryCount ?? pages.reduce((sum, page) => sum + page.entryCount, 0);
  const totalEntryCount = readStats?.totalEntryCount ?? activeEntryCount;
  const storageReads = readStats?.storageReads ?? emptyMatterStorageReads();
  if (snapshotSavedAt === undefined) {
    rememberOpeningSnapshot(service, actor, threadId, catalog);
    (diagnostics.logger ?? log).info?.(
      {
        invocationId: diagnostics.invocationId,
        threadId,
        catId,
        elapsedMs: Math.round(performance.now() - started),
        pageCount: pages.length,
        renderedCount: items.length,
        activeEntryCount,
        totalEntryCount,
        storageReads,
      },
      '[F332] Opening matter directory loaded',
    );
  } else {
    (diagnostics.logger ?? log).info?.(
      {
        invocationId: diagnostics.invocationId,
        threadId,
        catId,
        ageSeconds,
        elapsedMs: snapshotElapsedMs ?? 0,
        retainedCount: pages.length,
        discardedCount,
        renderedCount: items.length,
        activeEntryCount,
        totalEntryCount,
        storageReads,
      },
      '[F332] Opening matter directory restored from snapshot',
    );
  }
  return Object.freeze({
    unavailable: false,
    preActionReminderIncluded: includePreActionReminder,
    entries,
    render(presentedItemKeys?: ReadonlySet<string>): string {
      if (!presentedItemKeys || presentedItemKeys.size === 0) return text;
      const unseen = items.filter((item) => !presentedItemKeys.has(matterOpeningItemKey(item)));
      if (unseen.length === items.length) return text;
      // The continuation pointer belongs to the full listing; it stays so a cat can page on.
      return render(
        unseen,
        nextCursor,
        ageSeconds,
        discardedCount,
        items.length - unseen.length,
        includePreActionReminder,
      );
    },
  });
}
