import { useCallback, useMemo, useState } from "react";
import type { TrendMetric } from "../../lib/usageTrend";
import {
  browserTZ,
  type HeatMetric,
  type PeriodPreset,
  type SortKey,
  type SplitBy,
  type TrendStyle,
} from "./usageFormat";

export interface LedgerFilters {
  agent: string;
  model: string;
  project: string;
  status: string;
  day: string;
  q: string;
}

const INITIAL_LEDGER_FILTERS: LedgerFilters = {
  agent: "",
  model: "",
  project: "",
  status: "all",
  day: "",
  q: "",
};

export function useUsageFilters() {
  const [period, setPeriod] = useState<PeriodPreset>("30d");
  const [customFrom, setCustomFrom] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 13);
    return d.toISOString().slice(0, 10);
  });
  const [customTo, setCustomTo] = useState(() => new Date().toISOString().slice(0, 10));

  const tz = useMemo(() => browserTZ(), []);
  const rangeParams = useMemo(() => {
    if (period === "custom") {
      return { from: customFrom, to: customTo, tz };
    }
    return { period, tz };
  }, [period, customFrom, customTo, tz]);

  const [sortBy, setSortBy] = useState<SortKey>("tokens");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [heatMetric, setHeatMetric] = useState<HeatMetric>("tokens");
  const [trendMetric, setTrendMetric] = useState<TrendMetric>("tokens");
  const [trendStyle, setTrendStyle] = useState<TrendStyle>("bars");
  const [splitBy, setSplitBy] = useState<SplitBy>("model");
  const [filters, setFilters] = useState<LedgerFilters>(INITIAL_LEDGER_FILTERS);
  const [ledgerOffset, setLedgerOffset] = useState(0);
  const [expandedRowId, setExpandedRowId] = useState<string | null>(null);
  const [topicQ, setTopicQ] = useState("");
  const [topicSort, setTopicSort] = useState<"tokens" | "cost" | "calls">("tokens");

  const updateFilter = useCallback(
    <K extends keyof LedgerFilters>(key: K, value: LedgerFilters[K]) => {
      setFilters((prev) => ({ ...prev, [key]: value }));
      setLedgerOffset(0);
    },
    [],
  );

  const selectPeriod = useCallback((next: PeriodPreset) => {
    setPeriod(next);
    setFilters((prev) => (prev.day ? { ...prev, day: "" } : prev));
    setLedgerOffset(0);
  }, []);

  const toggleCollapse = useCallback((key: string) => {
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const toggleExpandRow = useCallback((id: string) => {
    setExpandedRowId((cur) => (cur === id ? null : id));
  }, []);

  return {
    period,
    selectPeriod,
    customFrom,
    setCustomFrom,
    customTo,
    setCustomTo,
    tz,
    rangeParams,
    sortBy,
    setSortBy,
    collapsed,
    toggleCollapse,
    heatMetric,
    setHeatMetric,
    trendMetric,
    setTrendMetric,
    trendStyle,
    setTrendStyle,
    splitBy,
    setSplitBy,
    filters,
    updateFilter,
    ledgerOffset,
    setLedgerOffset,
    expandedRowId,
    toggleExpandRow,
    topicQ,
    setTopicQ,
    topicSort,
    setTopicSort,
  };
}
