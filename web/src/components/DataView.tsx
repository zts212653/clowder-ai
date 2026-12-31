import { Copy, Database, HardDrive } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Agent, CommonsColumn, CommonsOverview, CommonsRow, Project } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { usePageTab } from "../lib/navHistory";
import { MemoryView } from "./MemoryView";
import { PageHeader, PageHeaderTabs } from "../ui/PageHeader";
import { RefreshSpinner } from "../ui/WorkingIndicator";
import { DataRowDrawer } from "./dataview/DataRowDrawer";
import { DataRowsGrid } from "./dataview/DataRowsGrid";
import { DataSchemaPanel } from "./dataview/DataSchemaPanel";
import { DataTablesRail } from "./dataview/DataTablesRail";
import { DataToolbar } from "./dataview/DataToolbar";
import {
  RAIL_STORAGE_KEY,
  readStoredBool,
  readStoredVisibleCols,
  WRAP_STORAGE_KEY,
  writeStoredVisibleCols,
} from "./dataview/dataCellRenderers";
import { useCommonsData } from "./dataview/useCommonsData";
import {
  describeReadFailure,
  identifyKeyColumns,
  orderColumnsForDisplay,
  pickDefaultVisibleCols,
  tildePath,
} from "./dataview/dataViewUtils";
import "./DataView.css";

interface DataViewProps {
  onOpenStorage: () => void;
  refreshRevision: number;
  onTableCountChange?: (count: number) => void;
  agents?: Agent[];
  projects?: Project[];
  memorySettingsTick?: number;
  onMemorySettingsConsumed?: () => void;
  memoryFocusTick?: number;
  onMemoryFocusConsumed?: () => void;
  onOpenMemberSettings?: () => void;
}

type DataTab = "commons" | "memory" | "dreams";

export function DataView({
  onOpenStorage,
  refreshRevision,
  onTableCountChange,
  agents = [],
  projects = [],
  memorySettingsTick,
  onMemorySettingsConsumed,
  memoryFocusTick = 0,
  onMemoryFocusConsumed,
  onOpenMemberSettings,
}: DataViewProps) {
  const { L, t } = useI18n();
  const [tab, setTab] = usePageTab<DataTab>("data", memoryFocusTick > 0 ? "memory" : "commons");
  // One header stays mounted across tabs; each panel portals its own actions into it.
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (memoryFocusTick > 0) {
      setTab("memory");
      onMemoryFocusConsumed?.();
    }
  }, [memoryFocusTick, onMemoryFocusConsumed]);

  const memoryHint = L(
    "伙伴固定主题记忆默认注入上下文，长尾记忆通过 MCP 或 CLI 按需检索，平时不占上下文。",
    "Companion living memories load by default. Long-tail memories use context only when retrieved via MCP or CLI.",
  );
  const storageButton = (
    <button
      className="icon-btn"
      onClick={onOpenStorage}
      title={L("查看存储空间", "View storage")}
      aria-label={L("查看存储空间", "View storage")}
    >
      <HardDrive size={15} />
    </button>
  );

  return (
    <div className="data-island">
      <PageHeader
        title={t("nav.data")}
        tabs={
          <PageHeaderTabs
            ariaLabel={L("数据与记忆页签", "Data & Memory tabs")}
            idPrefix="data"
            items={[
              { id: "commons", label: L("共享库", "Shared DB") },
              { id: "memory", label: L("长尾记忆", "Long-tail memory"), title: memoryHint },
              { id: "dreams", label: L("做梦日志", "Dream log") },
            ]}
            value={tab}
            onChange={setTab}
          />
        }
        actionsRef={setActionsSlot}
      />
      {tab === "commons" ? (
        <div id="data-panel-commons" role="tabpanel" aria-labelledby="data-tab-commons" className="data-tabpanel">
          <CommonsDataView
            refreshRevision={refreshRevision}
            onTableCountChange={onTableCountChange}
            actionsSlot={actionsSlot}
            storageButton={storageButton}
          />
        </div>
      ) : (
        <MemoryView
          memorySettingsTick={memorySettingsTick}
          onMemorySettingsConsumed={onMemorySettingsConsumed}
          agents={agents}
          projects={projects}
          view={tab === "dreams" ? "dreams" : "items"}
          onOpenDreams={() => setTab("dreams")}
          actionsSlot={actionsSlot}
          storageButton={storageButton}
          onOpenMemberSettings={onOpenMemberSettings}
        />
      )}
    </div>
  );
}

function useCommonsColumnVisibility(selectedTable: string, rawColumns: CommonsColumn[]) {
  const [visibleColsByTable, setVisibleColsByTable] = useState<Record<string, Set<string>>>({});
  const orderedColumns = useMemo(() => orderColumnsForDisplay(rawColumns), [rawColumns]);
  const keyCols = useMemo(() => identifyKeyColumns(rawColumns), [rawColumns]);

  const colIndexByName = useMemo(() => {
    const map = new Map<string, number>();
    rawColumns.forEach((c, idx) => map.set(c.name, idx));
    return map;
  }, [rawColumns]);

  const visibleColSet = useMemo(() => {
    if (!selectedTable || orderedColumns.length === 0) return new Set<string>();
    const existing = visibleColsByTable[selectedTable];
    if (existing) {
      const valid = new Set([...existing].filter((name) => colIndexByName.has(name)));
      if (valid.size > 0) return valid;
    }
    return readStoredVisibleCols(selectedTable, orderedColumns);
  }, [selectedTable, orderedColumns, visibleColsByTable, colIndexByName]);

  const displayedColumns = useMemo(() => {
    const list = orderedColumns.filter((c) => visibleColSet.has(c.name));
    return list.length > 0 ? list : orderedColumns.slice(0, 1);
  }, [orderedColumns, visibleColSet]);

  const handleToggleColumn = (colName: string) => {
    if (!selectedTable) return;
    const next = new Set(visibleColSet);
    if (next.has(colName)) {
      if (next.size <= 1) return;
      next.delete(colName);
    } else {
      next.add(colName);
    }
    writeStoredVisibleCols(selectedTable, next);
    setVisibleColsByTable((prev) => ({ ...prev, [selectedTable]: next }));
  };

  const handleSelectAllCols = () => {
    if (!selectedTable) return;
    const next = new Set(orderedColumns.map((c) => c.name));
    writeStoredVisibleCols(selectedTable, next);
    setVisibleColsByTable((prev) => ({ ...prev, [selectedTable]: next }));
  };

  const handleResetDefaultCols = () => {
    if (!selectedTable) return;
    const next = pickDefaultVisibleCols(orderedColumns);
    writeStoredVisibleCols(selectedTable, next);
    setVisibleColsByTable((prev) => ({ ...prev, [selectedTable]: next }));
  };

  return {
    orderedColumns,
    keyCols,
    colIndexByName,
    visibleColSet,
    displayedColumns,
    handleToggleColumn,
    handleSelectAllCols,
    handleResetDefaultCols,
  };
}

interface CommonsEmptyOrErrorViewProps {
  overview: CommonsOverview | null;
  overviewLoading: boolean;
  overviewErr: string | null;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
}

function CommonsEmptyOrErrorView(p: CommonsEmptyOrErrorViewProps) {
  const { L } = useI18n();
  if (p.overviewLoading && !p.overview) return null;
  if (p.overviewErr && !p.overview) {
    return (
      <div className="data-error-banner">
        {L(`读取共享库失败：${p.overviewErr}`, `Failed to load Shared DB: ${p.overviewErr}`)}
      </div>
    );
  }
  const displayPath = tildePath(p.overview?.path) || "~/.clowder-l/clowder.db.commons/workspace.db";
  return (
    <div className="empty-stage">
      <div className="empty-stage-ico"><Database size={20} strokeWidth={1.8} /></div>
      <h3 className="empty-stage-title">{L("猫猫们还没有写入共享数据", "No shared data yet")}</h3>
      <p className="empty-stage-desc">
        {L("这是所有项目与成员共用的空白 SQLite 空间。只要有成员通过 ", "A shared SQLite workspace for all projects and members. Tables and rows created via ")}
        <code>clowder db</code>
        {L(" 建表或写入记录，这里会自动同步出现。", " will appear here automatically.")}
      </p>
      <button type="button" className="data-empty-path" title={L("点击复制数据库文件路径", "Click to copy database file path")} onClick={() => p.onCopy("db-path", p.overview?.path || displayPath)}>
        <span>{displayPath}</span>
        <Copy size={12} />
        {p.copiedKey === "db-path" && <span style={{ color: "var(--green)" }}>{L("已复制", "Copied")}</span>}
      </button>
    </div>
  );
}

function useCommonsUiPrefs() {
  const [railOpen, setRailOpen] = useState<boolean>(() => readStoredBool(RAIL_STORAGE_KEY, true));
  const [wrapRows, setWrapRows] = useState<boolean>(() => readStoredBool(WRAP_STORAGE_KEY, true));
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [localUpdatedLabel, setLocalUpdatedLabel] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const labelTimerRef = useRef<number | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(RAIL_STORAGE_KEY, String(railOpen));
    } catch {
      // ignore
    }
  }, [railOpen]);

  useEffect(() => {
    try {
      window.localStorage.setItem(WRAP_STORAGE_KEY, String(wrapRows));
    } catch {
      // ignore
    }
  }, [wrapRows]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (labelTimerRef.current !== null) window.clearTimeout(labelTimerRef.current);
    };
  }, []);

  const flashLabel = useCallback((text: string | null) => {
    setLocalUpdatedLabel(text);
    if (labelTimerRef.current !== null) window.clearTimeout(labelTimerRef.current);
    if (text !== null) labelTimerRef.current = window.setTimeout(() => setLocalUpdatedLabel(null), 2400);
  }, []);

  const handleCopy = (key: string, text: string) => {
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedKey(key);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey((curr) => (curr === key ? null : curr));
    }, 1200);
  };

  return { railOpen, setRailOpen, wrapRows, setWrapRows, copiedKey, localUpdatedLabel, flashLabel, handleCopy };
}

function CommonsDataContentArea({
  mode,
  activeTableSummary,
  data,
  cols,
  wrapRows,
  copiedKey,
  selectedRowIndex,
  selectedRowFromPage,
  onCopy,
}: {
  mode: "data" | "schema";
  activeTableSummary: CommonsOverview["tables"][number] | null;
  data: ReturnType<typeof useCommonsData>;
  cols: ReturnType<typeof useCommonsColumnVisibility>;
  wrapRows: boolean;
  copiedKey: string | null;
  selectedRowIndex: number;
  selectedRowFromPage: CommonsRow | null;
  onCopy: (key: string, text: string) => void;
}) {
  const { L } = useI18n();
  if (mode === "schema" && activeTableSummary) {
    return <DataSchemaPanel tableSummary={activeTableSummary} copiedKey={copiedKey} onCopy={onCopy} />;
  }
  if (data.rowsErr && !data.rowsPage) {
    return (
      <div className="data-error-banner">
        {L(
          `读取表「${data.selectedTable}」失败：${data.rowsErr}`,
          `Failed to load table “${data.selectedTable}”: ${data.rowsErr}`,
        )}
      </div>
    );
  }
  const drawerOpen = Boolean(data.selectedRowKey && (data.rowDetail || selectedRowFromPage));
  return (
    <>
      <DataRowsGrid
        displayedColumns={cols.displayedColumns}
        colIndexByName={cols.colIndexByName}
        keyCols={cols.keyCols}
        rowsPage={data.rowsPage}
        rowsLoading={data.rowsLoading}
        debouncedQuery={data.debouncedQuery}
        sortCol={data.sortCol}
        sortDir={data.sortDir}
        wrapRows={wrapRows}
        selectedRowKey={data.selectedRowKey}
        offset={data.offset}
        onSort={data.toggleSort}
        onSelectRow={data.selectRow}
        onChangeOffset={data.setOffset}
      />
      {drawerOpen && data.selectedRowKey && (
        <DataRowDrawer
          selectedTable={data.selectedTable}
          selectedRowKey={data.selectedRowKey}
          selectedRowIndex={selectedRowIndex}
          selectedRowFromPage={selectedRowFromPage}
          rowsPage={data.rowsPage}
          fallbackColumns={activeTableSummary?.columns ?? []}
          rowDetail={data.rowDetail}
          rowDetailLoading={data.rowDetailLoading}
          keyCols={cols.keyCols}
          copiedKey={copiedKey}
          onSelectRowKey={(key) => data.selectRow(key)}
          onClose={() => data.selectRow(null)}
          onCopy={onCopy}
        />
      )}
    </>
  );
}

function useCommonsViewDerived(data: ReturnType<typeof useCommonsData>) {
  const { L } = useI18n();
  const [manualSpinning, setManualSpinning] = useState(false);

  const activeTableSummary = useMemo(
    () => data.overview?.tables.find((t) => t.name === data.selectedTable) ?? null,
    [data.overview, data.selectedTable],
  );
  const rawColumns: CommonsColumn[] = useMemo(
    () => data.rowsPage?.columns ?? activeTableSummary?.columns ?? [],
    [data.rowsPage, activeTableSummary],
  );
  const cols = useCommonsColumnVisibility(data.selectedTable, rawColumns);
  const selectedRowIndex = useMemo(
    () => (!data.selectedRowKey || !data.rowsPage ? -1 : data.rowsPage.rows.findIndex((r) => r.rowKey === data.selectedRowKey)),
    [data.selectedRowKey, data.rowsPage],
  );
  const selectedRowFromPage: CommonsRow | null = useMemo(
    () => (selectedRowIndex < 0 || !data.rowsPage ? null : data.rowsPage.rows[selectedRowIndex] ?? null),
    [selectedRowIndex, data.rowsPage],
  );

  const handleManualRefresh = async () => {
    setManualSpinning(true);
    try {
      await data.refresh(L("已同步最新", "Up to date"));
    } finally {
      window.setTimeout(() => setManualSpinning(false), 320);
    }
  };

  return { activeTableSummary, cols, selectedRowIndex, selectedRowFromPage, manualSpinning, handleManualRefresh };
}

function CommonsDataView({
  refreshRevision,
  onTableCountChange,
  actionsSlot,
  storageButton,
}: Pick<DataViewProps, "refreshRevision" | "onTableCountChange"> & {
  actionsSlot: HTMLElement | null;
  storageButton: ReactNode;
}) {
  const { L } = useI18n();
  const [mode, setMode] = useState<"data" | "schema">("data");
  const prefs = useCommonsUiPrefs();
  const data = useCommonsData({ mode, refreshRevision, onTableCountChange, onFlashLabel: prefs.flashLabel });
  const view = useCommonsViewDerived(data);

  const loading = data.overviewLoading && !data.overview;
  const { stale, blank } = describeReadFailure({
    mode, selectedTable: data.selectedTable,
    hasOverview: Boolean(data.overview), overviewErr: data.overviewErr,
    hasRows: Boolean(data.rowsPage), rowsErr: data.rowsErr,
  });
  // Once a failure has shown, an earlier success must not light up again when the error clears midway.
  const { flashLabel } = prefs;
  useEffect(() => { if (stale || blank) flashLabel(null); }, [stale, blank, flashLabel]);
  const livePill = stale
    ? {
        tone: " is-stale",
        dot: " is-warn",
        text: <>{L("刷新失败", "Refresh failed")}<span className="data-live-kept">{L("（保留旧值）", " (cached)")}</span></>,
        title: L(`刷新失败（保留旧值）：${stale}`, `Refresh failed (cached): ${stale}`),
      }
    : {
        tone: prefs.localUpdatedLabel ? " is-updated" : "",
        dot: loading ? " is-idle" : "",
        text: loading ? L("正在读取…", "Loading…") : prefs.localUpdatedLabel ?? L("自动同步中", "Live sync"),
        title: L("共享 SQLite · 只读，监听 workspace.db 变更自动刷新", "Shared SQLite, read-only. Watches workspace.db for live updates"),
      };
  const headerActions = actionsSlot && createPortal(
    <>
      {!blank && (
        <span className={`data-live-pill${livePill.tone}`} title={livePill.title}>
          <span className={`data-live-dot${livePill.dot}`} /><span>{livePill.text}</span>
        </span>
      )}
      <button type="button" className="icon-btn data-refresh-btn" title={L("立即刷新", "Refresh now")} aria-label={L("立即刷新", "Refresh now")} onClick={() => void view.handleManualRefresh()}>
        <RefreshSpinner active={view.manualSpinning} size={14} />
      </button>
      {storageButton}
    </>,
    actionsSlot,
  );

  if (!data.overview?.exists || data.overview.tables.length === 0) {
    return (
      <>
        {headerActions}
        <CommonsEmptyOrErrorView
          overview={data.overview}
          overviewLoading={data.overviewLoading}
          overviewErr={data.overviewErr}
          copiedKey={prefs.copiedKey}
          onCopy={prefs.handleCopy}
        />
      </>
    );
  }

  return (
    <>
      {headerActions}
      <div className="data-layout">
        {prefs.railOpen && (
          <DataTablesRail overview={data.overview} selectedTable={data.selectedTable} onSelectTable={data.selectTable} />
        )}
        <section className="data-main" aria-label={L("数据内容", "Table content")}>
          <DataToolbar
            overview={data.overview}
            selectedTable={data.selectedTable}
            activeTableSummary={view.activeTableSummary}
            railOpen={prefs.railOpen}
            mode={mode}
            searchInput={data.searchInput}
            wrapRows={prefs.wrapRows}
            orderedColumns={view.cols.orderedColumns}
            displayedColumns={view.cols.displayedColumns}
            visibleColSet={view.cols.visibleColSet}
            onToggleRail={() => prefs.setRailOpen((v) => !v)}
            onSelectTable={data.selectTable}
            onChangeMode={setMode}
            onChangeSearch={data.setSearchInput}
            onClearSearch={() => {
              data.setDebouncedQuery("");
              data.setOffset(0);
            }}
            onChangeWrapRows={prefs.setWrapRows}
            onToggleColumn={view.cols.handleToggleColumn}
            onResetDefaultCols={view.cols.handleResetDefaultCols}
            onSelectAllCols={view.cols.handleSelectAllCols}
          />
          <CommonsDataContentArea
            mode={mode}
            activeTableSummary={view.activeTableSummary}
            data={data}
            cols={view.cols}
            wrapRows={prefs.wrapRows}
            copiedKey={prefs.copiedKey}
            selectedRowIndex={view.selectedRowIndex}
            selectedRowFromPage={view.selectedRowFromPage}
            onCopy={prefs.handleCopy}
          />
        </section>
      </div>
    </>
  );
}
