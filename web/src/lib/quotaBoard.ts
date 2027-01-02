import type { UsageQuotaCard, UsageQuotaWindow } from "./api.ts";
import { inferWindowSpanMs } from "./quotaPace.ts";

const STORAGE_KEY = "clowder.quota.board.v1";

export interface QuotaBoardPrefs {
  /** Per-provider manual account ordering (by quotaCardKey). */
  poolOrders: Record<string, string[]>;
  /** Manual ordering for single-account providers (by quotaCardKey). */
  singleOrder: string[];
  /** Per-provider hidden model groups (empty or absent = all groups visible). */
  hiddenGroups: Record<string, string[]>;
}

export interface QuotaPoolColumn {
  key: string;
  group: string;
  name: string;
  spanMs: number;
}

export interface QuotaPool {
  provider: string;
  name: string;
  cards: UsageQuotaCard[];
  groups: string[];
  visibleGroups: string[];
  hiddenDangerGroups: Set<string>;
  columns: QuotaPoolColumn[];
}

export function emptyQuotaBoardPrefs(): QuotaBoardPrefs {
  return { poolOrders: {}, singleOrder: [], hiddenGroups: {} };
}

export function readQuotaBoardPrefs(): QuotaBoardPrefs {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return emptyQuotaBoardPrefs();
    const parsed = JSON.parse(raw) as Partial<QuotaBoardPrefs> | null;
    if (!parsed || typeof parsed !== "object") return emptyQuotaBoardPrefs();
    const poolOrders: Record<string, string[]> = {};
    if (parsed.poolOrders && typeof parsed.poolOrders === "object") {
      for (const [k, v] of Object.entries(parsed.poolOrders)) {
        if (Array.isArray(v)) poolOrders[k] = v.filter((x): x is string => typeof x === "string");
      }
    }
    const hiddenGroups: Record<string, string[]> = {};
    if (parsed.hiddenGroups && typeof parsed.hiddenGroups === "object") {
      for (const [k, v] of Object.entries(parsed.hiddenGroups)) {
        if (Array.isArray(v)) hiddenGroups[k] = v.filter((x): x is string => typeof x === "string");
      }
    }
    const singleOrder = Array.isArray(parsed.singleOrder)
      ? parsed.singleOrder.filter((x): x is string => typeof x === "string")
      : [];
    return { poolOrders, singleOrder, hiddenGroups };
  } catch {
    return emptyQuotaBoardPrefs();
  }
}

export function writeQuotaBoardPrefs(prefs: QuotaBoardPrefs): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}

export function quotaCardKey(card: Pick<UsageQuotaCard, "accountId" | "provider" | "account" | "name">): string {
  return card.accountId || `${card.provider}:${card.account ?? card.name}`;
}

export function quotaWindowKey(w: Pick<UsageQuotaWindow, "group" | "name">): string {
  return `${w.group ?? ""}::${w.name}`;
}

/** Trim noisy trailing "models" word while preserving provider-authored names. */
export function shortQuotaGroupName(group: string): string {
  return group
    .replace(/\s+models$/i, "")
    .replace(/\s+and\s+/i, " & ")
    .trim();
}

/** Order windows by natural time span (5h -> 1d -> 7d -> 30d), preserving original order on ties. */
export function sortQuotaWindows(windows: UsageQuotaWindow[]): UsageQuotaWindow[] {
  return windows
    .map((w, idx) => ({ w, idx, span: inferWindowSpanMs(w) }))
    .sort((a, b) => {
      if (a.span > 0 && b.span > 0 && a.span !== b.span) return a.span - b.span;
      return a.idx - b.idx;
    })
    .map((x) => x.w);
}

/** True when card.balance duplicates an already-rendered display window (e.g. DeepSeek). */
export function isBalanceDuplicatedInWindows(card: Pick<UsageQuotaCard, "balance" | "windows">): boolean {
  const bal = (card.balance ?? "").trim();
  if (!bal) return false;
  return (card.windows ?? []).some((w) => (w.display ?? "").trim() === bal);
}

export function applyManualOrder<T>(items: T[], getKey: (item: T) => string, savedOrder: string[]): T[] {
  if (!savedOrder.length) return items;
  const rank = new Map<string, number>();
  savedOrder.forEach((id, i) => rank.set(id, i));
  return items
    .map((item, idx) => ({ item, idx, r: rank.get(getKey(item)) }))
    .sort((a, b) => {
      if (a.r !== undefined && b.r !== undefined) return a.r - b.r;
      if (a.r !== undefined) return -1;
      if (b.r !== undefined) return 1;
      return a.idx - b.idx;
    })
    .map((x) => x.item);
}

export function reorderKeys(currentKeys: string[], dragKey: string, targetKey: string, before: boolean): string[] {
  if (dragKey === targetKey) return currentKeys;
  const next = [...currentKeys];
  const from = next.indexOf(dragKey);
  if (from < 0) return currentKeys;
  next.splice(from, 1);
  let to = next.indexOf(targetKey);
  if (to < 0) return currentKeys;
  if (!before) to += 1;
  next.splice(to, 0, dragKey);
  return next;
}

export function toggleHiddenGroup(
  groups: string[],
  currentHidden: string[],
  targetGroup: string,
): string[] {
  const hiddenSet = new Set(currentHidden.filter((g) => groups.includes(g)));
  if (hiddenSet.has(targetGroup)) {
    hiddenSet.delete(targetGroup);
  } else {
    const visibleCount = groups.filter((g) => !hiddenSet.has(g)).length;
    if (visibleCount <= 1) return [...hiddenSet];
    hiddenSet.add(targetGroup);
  }
  return [...hiddenSet];
}

/**
 * Partition cards into:
 * - pools: providers with >=2 accounts (merged into aligned multi-account tables)
 * - singles: providers with 1 account (compact horizontal single-row list)
 */
export function partitionQuotaCards(
  cards: UsageQuotaCard[],
  prefs: QuotaBoardPrefs,
  poolSortCols: Record<string, string | null> = {},
): { pools: QuotaPool[]; singles: UsageQuotaCard[] } {
  const byProvider = new Map<string, UsageQuotaCard[]>();
  for (const card of cards) {
    const list = byProvider.get(card.provider);
    if (list) list.push(card);
    else byProvider.set(card.provider, [card]);
  }

  const pools: QuotaPool[] = [];
  const rawSingles: UsageQuotaCard[] = [];

  for (const [provider, groupCards] of byProvider.entries()) {
    if (groupCards.length < 2) {
      rawSingles.push(groupCards[0]);
      continue;
    }

    // Collect distinct model groups and columns across all accounts in the pool.
    const groups: string[] = [];
    const colMap = new Map<string, QuotaPoolColumn>();
    for (const c of groupCards) {
      for (const w of c.windows ?? []) {
        if (w.display) continue;
        const g = w.group ?? "";
        if (g && !groups.includes(g)) groups.push(g);
        const key = quotaWindowKey(w);
        if (!colMap.has(key)) {
          colMap.set(key, { key, group: g, name: w.name, spanMs: inferWindowSpanMs(w) });
        }
      }
    }

    const hiddenList = prefs.hiddenGroups[provider] ?? [];
    const hiddenSet = new Set(hiddenList.filter((g) => groups.includes(g)));
    const visibleGroups = groups.length > 0 ? groups.filter((g) => !hiddenSet.has(g)) : [];
    const effectiveGroups = visibleGroups.length > 0 ? visibleGroups : groups;

    const hiddenDangerGroups = new Set<string>();
    for (const g of hiddenSet) {
      const hasDanger = groupCards.some((c) =>
        (c.windows ?? []).some((w) => (w.group ?? "") === g && !w.display && (w.usedPercent || 0) >= 90),
      );
      if (hasDanger) hiddenDangerGroups.add(g);
    }

    // Order columns: group order, then short -> long time span within each group.
    const allCols = [...colMap.values()].filter(
      (col) => groups.length === 0 || effectiveGroups.includes(col.group),
    );
    const groupIdx = new Map(groups.map((g, i) => [g, i]));
    allCols.sort((a, b) => {
      const ga = groupIdx.get(a.group) ?? 0;
      const gb = groupIdx.get(b.group) ?? 0;
      if (ga !== gb) return ga - gb;
      if (a.spanMs > 0 && b.spanMs > 0 && a.spanMs !== b.spanMs) return a.spanMs - b.spanMs;
      return 0;
    });

    let orderedCards = applyManualOrder(groupCards, quotaCardKey, prefs.poolOrders[provider] ?? []);
    const sortCol = poolSortCols[provider];
    if (sortCol && allCols.some((c) => c.key === sortCol)) {
      orderedCards = [...orderedCards].sort((a, b) => {
        const wa = (a.windows ?? []).find((w) => quotaWindowKey(w) === sortCol);
        const wb = (b.windows ?? []).find((w) => quotaWindowKey(w) === sortCol);
        const ua = wa ? wa.usedPercent : 101;
        const ub = wb ? wb.usedPercent : 101;
        return ua - ub;
      });
    }

    pools.push({
      provider,
      name: groupCards[0].name,
      cards: orderedCards,
      groups,
      visibleGroups: effectiveGroups,
      hiddenDangerGroups,
      columns: allCols,
    });
  }

  const singles = applyManualOrder(rawSingles, quotaCardKey, prefs.singleOrder);
  return { pools, singles };
}
