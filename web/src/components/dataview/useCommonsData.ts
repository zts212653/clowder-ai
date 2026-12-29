import { useCallback, useEffect, useRef, useState } from "react";
import { api, type CommonsOverview, type CommonsRowDetail, type CommonsRowsPage } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { fetchCached, getCached, VIEW_CACHE_KEYS } from "../../lib/viewCache";
import { commonsRowsCacheKey, PAGE_SIZE } from "./dataCellRenderers";
import { refreshSucceeded } from "./dataViewUtils";

export interface UseCommonsDataArgs {
  mode: "data" | "schema";
  refreshRevision: number;
  onTableCountChange?: (count: number) => void;
  onFlashLabel: (text: string) => void;
}

function useCommonsRowDetailState(params: {
  selectedTable: string;
  hasRowId: boolean;
  mode: "data" | "schema";
  refreshRevision: number;
}) {
  const { selectedTable, hasRowId, mode, refreshRevision } = params;
  const [selectedRowKey, setSelectedRowKey] = useState<string | null>(null);
  const [rowDetail, setRowDetail] = useState<CommonsRowDetail | null>(null);
  const [rowDetailLoading, setRowDetailLoading] = useState(false);
  const detailReqSeqRef = useRef(0);

  useEffect(() => {
    if (!selectedRowKey || !selectedTable || !hasRowId || mode !== "data") {
      detailReqSeqRef.current++;
      setRowDetail(null);
      setRowDetailLoading(false);
      return;
    }
    if (!/^-?\d+$/.test(selectedRowKey)) {
      setRowDetail(null);
      return;
    }
    const seq = ++detailReqSeqRef.current;
    setRowDetailLoading(true);
    api.getCommonsTableRow(selectedTable, selectedRowKey)
      .then((detail) => { if (seq === detailReqSeqRef.current) setRowDetail(detail); })
      .catch(() => { if (seq === detailReqSeqRef.current) setRowDetail(null); })
      .finally(() => { if (seq === detailReqSeqRef.current) setRowDetailLoading(false); });
  }, [selectedRowKey, selectedTable, hasRowId, mode, refreshRevision]);

  const selectRow = useCallback((rowKey: string | null) => {
    setSelectedRowKey(rowKey);
    if (rowKey === null) setRowDetail(null);
  }, []);

  return { selectedRowKey, setSelectedRowKey, rowDetail, setRowDetail, rowDetailLoading, selectRow };
}

function useCommonsRowsState(
  initialRows: CommonsRowsPage | null,
  debouncedQuery: string,
  sortCol: string,
  sortDir: "asc" | "desc",
  offset: number,
) {
  const [rowsPage, setRowsPage] = useState<CommonsRowsPage | null>(initialRows);
  const [rowsLoading, setRowsLoading] = useState(false);
  const [rowsErr, setRowsErr] = useState<string | null>(null);
  const rowsReqSeqRef = useRef(0);
  // Which request the page on screen answers. The row cache cannot tell: change events clear it before refreshing.
  const shownKeyRef = useRef(initialRows ? commonsRowsCacheKey(initialRows.table, "", "", "asc", 0) : "");

  /** Resolves to true only when this request succeeded and was not superseded. */
  const loadRows = useCallback(async (tableName: string, silent = false): Promise<boolean> => {
    if (!tableName) { setRowsPage(null); return false; }
    const seq = ++rowsReqSeqRef.current;
    const cacheKey = commonsRowsCacheKey(tableName, debouncedQuery, sortCol, sortCol ? sortDir : "asc", offset);
    const hit = silent ? undefined : getCached<CommonsRowsPage>(cacheKey);
    if (hit) { shownKeyRef.current = cacheKey; setRowsPage(hit); setRowsErr(null); }
    else if (!silent) setRowsLoading(true);
    try {
      const page = await fetchCached(cacheKey, () => api.getCommonsTableRows(tableName, {
        q: debouncedQuery || undefined, sort: sortCol || undefined, dir: sortCol ? sortDir : undefined, limit: PAGE_SIZE, offset,
      }), { force: true, bucketPrefix: VIEW_CACHE_KEYS.commonsRowsPrefix, maxBucketEntries: 24 });
      if (seq !== rowsReqSeqRef.current) return false;
      shownKeyRef.current = cacheKey;
      setRowsPage(page); setRowsErr(null);
      return true;
    } catch (e) {
      if (seq !== rowsReqSeqRef.current) return false;
      setRowsErr(e instanceof Error ? e.message : String(e));
      // Keep the page only if it answers this same request; another table or query would mislead.
      if (shownKeyRef.current !== cacheKey) setRowsPage(null);
      return false;
    } finally {
      if (!silent && seq === rowsReqSeqRef.current) setRowsLoading(false);
    }
  }, [debouncedQuery, sortCol, sortDir, offset]);

  return { rowsPage, setRowsPage, rowsLoading, rowsErr, setRowsErr, loadRows };
}

export function useCommonsData({ mode, refreshRevision, onTableCountChange, onFlashLabel }: UseCommonsDataArgs) {
  const { L } = useI18n();
  const cachedOverview = getCached<CommonsOverview>(VIEW_CACHE_KEYS.commonsOverview) ?? null;
  const initialTable = cachedOverview?.tables[0]?.name ?? "";
  const initialRows = initialTable
    ? getCached<CommonsRowsPage>(commonsRowsCacheKey(initialTable, "", "", "asc", 0)) ?? null
    : null;

  const [overview, setOverview] = useState<CommonsOverview | null>(cachedOverview);
  const [overviewLoading, setOverviewLoading] = useState(!cachedOverview);
  const [overviewErr, setOverviewErr] = useState<string | null>(null);
  const [selectedTable, setSelectedTable] = useState<string>(initialTable);
  const [searchInput, setSearchInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [sortCol, setSortCol] = useState<string>("");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [offset, setOffset] = useState(0);

  const overviewReqSeqRef = useRef(0);
  const { rowsPage, setRowsPage, rowsLoading, rowsErr, setRowsErr, loadRows } =
    useCommonsRowsState(initialRows, debouncedQuery, sortCol, sortDir, offset);
  const detailState = useCommonsRowDetailState({
    selectedTable, hasRowId: Boolean(rowsPage?.hasRowId), mode, refreshRevision,
  });

  useEffect(() => {
    const id = window.setTimeout(() => { setDebouncedQuery(searchInput.trim()); setOffset(0); }, 220);
    return () => window.clearTimeout(id);
  }, [searchInput]);

  /** Resolves to the overview only when this request succeeded and was not superseded. */
  const loadOverview = useCallback(async (silent = false, force = false): Promise<CommonsOverview | null> => {
    const seq = ++overviewReqSeqRef.current;
    const hasHit = Boolean(getCached<CommonsOverview>(VIEW_CACHE_KEYS.commonsOverview));
    if (!silent && !hasHit) setOverviewLoading(true);
    try {
      const res = await fetchCached(VIEW_CACHE_KEYS.commonsOverview, () => api.getCommonsOverview(), { force });
      if (seq !== overviewReqSeqRef.current) return null;
      setOverview(res);
      setOverviewErr(null);
      onTableCountChange?.(res.tables.length);
      if (res.tables.length === 0) {
        setSelectedTable(""); setRowsPage(null); detailState.selectRow(null); setRowsErr(null);
      } else {
        setSelectedTable((curr) => (curr && res.tables.some((t) => t.name === curr) ? curr : (res.tables[0]?.name ?? "")));
      }
      return res;
    } catch (e) {
      if (seq === overviewReqSeqRef.current) setOverviewErr(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      if (seq === overviewReqSeqRef.current) setOverviewLoading(false);
    }
  }, [onTableCountChange, detailState.selectRow, setRowsPage, setRowsErr]);

  useEffect(() => { void loadOverview(false); }, [loadOverview]);

  const refreshSeqRef = useRef(0);
  useEffect(() => {
    // The view changed, so a round still running can no longer vouch for what is on screen.
    refreshSeqRef.current++;
    if (selectedTable && mode === "data") void loadRows(selectedTable, false);
  }, [selectedTable, mode, loadRows]);

  // Shared by manual and automatic refresh. Failures surface through overviewErr / rowsErr.
  const refresh = useCallback(async (doneLabel: string) => {
    const seq = ++refreshSeqRef.current;
    const [res, rowsOk] = await Promise.all([
      loadOverview(true, true),
      mode === "data" && selectedTable ? loadRows(selectedTable, true) : true,
    ]);
    if (seq !== refreshSeqRef.current) return;
    if (refreshSucceeded({ mode, selectedTable, overview: res, rowsOk })) onFlashLabel(doneLabel);
  }, [loadOverview, loadRows, selectedTable, mode, onFlashLabel]);

  const prevRevRef = useRef(refreshRevision);
  useEffect(() => {
    if (refreshRevision === prevRevRef.current) return;
    prevRevRef.current = refreshRevision;
    void refresh(L("刚更新", "Updated"));
  }, [refreshRevision, refresh, L]);

  const selectTable = useCallback((name: string) => {
    if (name === selectedTable) return;
    setSelectedTable(name); setSearchInput(""); setDebouncedQuery("");
    setSortCol(""); setSortDir("asc"); setOffset(0); detailState.selectRow(null); setRowsErr(null);
  }, [selectedTable, detailState.selectRow, setRowsErr]);

  const toggleSort = useCallback((colName: string) => {
    if (sortCol === colName) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else { setSortCol(colName); setSortDir("asc"); }
    setOffset(0);
  }, [sortCol]);

  return {
    overview, overviewLoading, overviewErr, selectedTable, searchInput, setSearchInput,
    debouncedQuery, setDebouncedQuery, sortCol, sortDir, offset, setOffset,
    rowsPage, rowsLoading, rowsErr,
    selectedRowKey: detailState.selectedRowKey, rowDetail: detailState.rowDetail,
    rowDetailLoading: detailState.rowDetailLoading, refresh,
    selectTable, toggleSort, selectRow: detailState.selectRow,
  };
}
