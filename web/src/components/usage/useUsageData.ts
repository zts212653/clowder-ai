import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  subscribeGlobalEvents,
  type UsageHeatmapResponse,
  type UsageLedgerResponse,
  type UsageModelPrice,
  type UsageQuotasResponse,
  type UsageSettings,
  type UsageSummaryResponse,
} from "../../lib/api";
import { mergeQuotasPreservingHistory } from "../../lib/quotaTrend";
import { VIEW_CACHE_KEYS, fetchCached, getCached, setCached } from "../../lib/viewCache";
import type { LedgerFilters } from "./useUsageFilters";
import {
  heatmapCacheKey,
  ledgerCacheKey,
  summaryCacheKey,
  type SplitBy,
  type UsageRangeParams,
  type UsageTab,
} from "./usageFormat";

export interface UseUsageDataOptions {
  tab: UsageTab;
  tz: string;
  rangeParams: UsageRangeParams;
  filters: LedgerFilters;
  splitBy: SplitBy;
  ledgerOffset: number;
}

function useUsageQuotasState() {
  const initialQuotas = getCached<UsageQuotasResponse>(VIEW_CACHE_KEYS.usageQuotas) ?? null;
  const [quotas, setQuotas] = useState<UsageQuotasResponse | null>(initialQuotas);
  const [quotasInitialLoading, setQuotasInitialLoading] = useState(!initialQuotas);
  const [refreshingAllQuotas, setRefreshingAllQuotas] = useState(false);
  const [refreshingProviders, setRefreshingProviders] = useState<Record<string, boolean>>({});
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const quotaRequest = useRef(0);
  const lastQuotas = useRef(initialQuotas);

  const applyQuotas = useCallback((next: UsageQuotasResponse) => {
    const merged = mergeQuotasPreservingHistory(lastQuotas.current, next);
    lastQuotas.current = merged;
    setCached(VIEW_CACHE_KEYS.usageQuotas, merged);
    setQuotas(merged);
    setNowMs(Date.now());
  }, []);

  const loadQuotas = useCallback(
    async (refresh = false, provider = "", accountId = "") => {
      const cleanProv = provider.trim();
      const cleanAccId = accountId.trim();
      const refreshKey = cleanAccId || cleanProv;
      if (refresh) {
        if (refreshKey) setRefreshingProviders((prev) => ({ ...prev, [refreshKey]: true }));
        else setRefreshingAllQuotas(true);
      } else if (!getCached<UsageQuotasResponse>(VIEW_CACHE_KEYS.usageQuotas)) {
        setQuotasInitialLoading(true);
      }
      try {
        const request = ++quotaRequest.current;
        const res = refresh
          ? await api.refreshUsageQuotas({ provider: cleanProv || undefined, accountId: cleanAccId || undefined, days: 30 })
          : await api.getUsageQuotas({ days: 30 });
        if (request === quotaRequest.current) applyQuotas(res);
      } finally {
        if (refresh) {
          if (refreshKey) {
            setRefreshingProviders((prev) => {
              if (!prev[refreshKey]) return prev;
              const next = { ...prev };
              delete next[refreshKey];
              return next;
            });
          } else {
            setRefreshingAllQuotas(false);
          }
        } else {
          setQuotasInitialLoading(false);
        }
      }
    },
    [applyQuotas],
  );

  useEffect(() => { void loadQuotas(false); }, [loadQuotas]);
  useEffect(() => subscribeGlobalEvents({
    onUsageQuotasUpdated: (next) => {
      quotaRequest.current++;
      applyQuotas(next);
    },
  }), [applyQuotas]);
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  return { quotas, quotasInitialLoading, refreshingAllQuotas, refreshingProviders, nowMs, loadQuotas };
}

function useUsageLedgerAndHeatmap({ tab, tz, rangeParams, filters, splitBy, ledgerOffset }: UseUsageDataOptions) {
  const [ledger, setLedger] = useState<UsageLedgerResponse | null>(
    () => getCached<UsageLedgerResponse>(ledgerCacheKey({ ...rangeParams, splitBy: "model", offset: 0 })) ?? null,
  );
  const [ledgerError, setLedgerError] = useState("");
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [heatmap, setHeatmap] = useState<UsageHeatmapResponse | null>(
    () => getCached<UsageHeatmapResponse>(heatmapCacheKey({ tz })) ?? null,
  );
  const ledgerRequest = useRef(0);

  const loadLedger = useCallback(async () => {
    const query = {
      ...rangeParams,
      agentId: filters.agent || undefined,
      model: filters.model || undefined,
      projectId: filters.project || undefined,
      status: filters.status !== "all" ? filters.status : undefined,
      day: filters.day || undefined,
      q: filters.q.trim() || undefined,
      splitBy,
      offset: ledgerOffset,
    };
    const request = ++ledgerRequest.current;
    setLedgerError("");
    const cacheKey = ledgerCacheKey(query);
    const hit = getCached<UsageLedgerResponse>(cacheKey);
    if (hit) setLedger(hit);
    else setLedgerLoading(true);
    try {
      const res = await fetchCached(cacheKey, () => api.getUsageRequests({ ...query, limit: 50 }), {
        bucketPrefix: VIEW_CACHE_KEYS.usageLedgerPrefix, maxBucketEntries: 24,
      });
      if (request === ledgerRequest.current) setLedger(res);
    } catch (error) {
      if (request !== ledgerRequest.current) return;
      setLedger(null);
      setLedgerError(String(error));
    } finally {
      if (request === ledgerRequest.current) setLedgerLoading(false);
    }
  }, [rangeParams, filters, splitBy, ledgerOffset]);

  const loadHeatmap = useCallback(async () => {
    const query = {
      tz,
      agentId: filters.agent || undefined,
      model: filters.model || undefined,
      projectId: filters.project || undefined,
      status: filters.status !== "all" ? filters.status : undefined,
    };
    const cacheKey = heatmapCacheKey(query);
    const hit = getCached<UsageHeatmapResponse>(cacheKey);
    if (hit) setHeatmap(hit);
    try {
      setHeatmap(await fetchCached(cacheKey, () => api.getUsageHeatmap(query), {
        bucketPrefix: VIEW_CACHE_KEYS.usageHeatmapPrefix, maxBucketEntries: 12,
      }));
    } catch {
      // ignore
    }
  }, [tz, filters.agent, filters.model, filters.project, filters.status]);

  useEffect(() => { if (tab === "requests") void loadLedger(); }, [tab, loadLedger]);
  useEffect(() => { if (tab === "requests") void loadHeatmap(); }, [tab, loadHeatmap]);

  return { ledger, ledgerError, ledgerLoading, heatmap, loadLedger, loadHeatmap };
}

export function useUsageData(options: UseUsageDataOptions) {
  const { tab, rangeParams } = options;
  const initialSummary = getCached<UsageSummaryResponse>(summaryCacheKey(rangeParams)) ?? null;
  const [summary, setSummary] = useState<UsageSummaryResponse | null>(initialSummary);
  const [summaryLoading, setSummaryLoading] = useState(!initialSummary);
  const [settings, setSettings] = useState<UsageSettings>(
    () => getCached<UsageSettings>(VIEW_CACHE_KEYS.usageSettings) ?? { currency: "USD", usdToCny: 7.25, customPrices: {} },
  );

  const quotasState = useUsageQuotasState();
  const ledgerState = useUsageLedgerAndHeatmap(options);

  const loadSettings = useCallback(async () => {
    try {
      setSettings(await fetchCached(VIEW_CACHE_KEYS.usageSettings, () => api.getUsageSettings()));
    } catch {
      // ignore
    }
  }, []);

  const loadSummary = useCallback(async () => {
    const cacheKey = summaryCacheKey(rangeParams);
    const hit = getCached<UsageSummaryResponse>(cacheKey);
    if (hit) setSummary(hit);
    else setSummaryLoading(true);
    try {
      setSummary(await fetchCached(cacheKey, () => api.getUsageSummary(rangeParams), {
        bucketPrefix: VIEW_CACHE_KEYS.usageSummaryPrefix, maxBucketEntries: 12,
      }));
    } finally {
      setSummaryLoading(false);
    }
  }, [rangeParams]);

  useEffect(() => { void loadSettings(); }, [loadSettings]);
  useEffect(() => { void loadSummary(); }, [loadSummary]);

  const toggleCurrency = useCallback(async () => {
    const next: UsageSettings = { ...settings, currency: settings.currency === "USD" ? "CNY" : "USD" };
    setSettings(next);
    setCached(VIEW_CACHE_KEYS.usageSettings, next);
    const saved = await api.saveUsageSettings(next);
    setCached(VIEW_CACHE_KEYS.usageSettings, saved);
    setSettings(saved);
    void loadSummary();
  }, [settings, loadSummary]);

  const saveModelPrice = useCallback(
    async (model: string, price: UsageModelPrice | null) => {
      const nextPrices = { ...settings.customPrices };
      const key = model.toLowerCase().trim();
      if (price === null) delete nextPrices[key];
      else nextPrices[key] = price;
      const saved = await api.saveUsageSettings({ ...settings, customPrices: nextPrices });
      setCached(VIEW_CACHE_KEYS.usageSettings, saved);
      setSettings(saved);
      await loadSummary();
      if (tab === "requests") {
        await ledgerState.loadLedger();
        await ledgerState.loadHeatmap();
      }
    },
    [settings, tab, loadSummary, ledgerState.loadLedger, ledgerState.loadHeatmap],
  );

  const refreshAll = useCallback(() => {
    void loadSummary();
    void quotasState.loadQuotas(true);
    if (tab === "requests") {
      void ledgerState.loadLedger();
      void ledgerState.loadHeatmap();
    }
  }, [tab, loadSummary, quotasState.loadQuotas, ledgerState.loadLedger, ledgerState.loadHeatmap]);

  return {
    summary, summaryLoading, ...quotasState, settings,
    ledger: ledgerState.ledger, ledgerError: ledgerState.ledgerError,
    ledgerLoading: ledgerState.ledgerLoading, heatmap: ledgerState.heatmap,
    loadLedger: ledgerState.loadLedger, toggleCurrency, saveModelPrice, refreshAll,
  };
}
