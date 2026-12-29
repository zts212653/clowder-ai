import { Check, ChevronDown, Columns3, PanelLeft } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { CommonsColumn, CommonsOverview, CommonsTableSummary } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { SearchField } from "../../ui/SearchField";

export interface DataToolbarProps {
  overview: CommonsOverview;
  selectedTable: string;
  activeTableSummary: CommonsTableSummary | null;
  railOpen: boolean;
  mode: "data" | "schema";
  searchInput: string;
  wrapRows: boolean;
  orderedColumns: CommonsColumn[];
  displayedColumns: CommonsColumn[];
  visibleColSet: Set<string>;
  onToggleRail: () => void;
  onSelectTable: (name: string) => void;
  onChangeMode: (mode: "data" | "schema") => void;
  onChangeSearch: (q: string) => void;
  onClearSearch: () => void;
  onChangeWrapRows: (wrap: boolean) => void;
  onToggleColumn: (colName: string) => void;
  onResetDefaultCols: () => void;
  onSelectAllCols: () => void;
}

function DataColumnVisibilityMenu({
  anchorRef, open, orderedColumns, displayedColumns, visibleColSet,
  onToggleOpen, onToggleColumn, onResetDefaultCols, onSelectAllCols,
}: {
  anchorRef: React.RefObject<HTMLDivElement | null>;
  open: boolean;
  orderedColumns: CommonsColumn[];
  displayedColumns: CommonsColumn[];
  visibleColSet: Set<string>;
  onToggleOpen: () => void;
  onToggleColumn: (colName: string) => void;
  onResetDefaultCols: () => void;
  onSelectAllCols: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="data-popover-anchor" ref={anchorRef}>
      <button type="button" className={`data-cols-btn${open ? " is-on" : ""}`} onClick={onToggleOpen} title={L("勾选要显示的列", "Choose visible columns")}>
        <Columns3 size={13} />
        <span>{L(`列 ${displayedColumns.length}/${orderedColumns.length}`, `Cols ${displayedColumns.length}/${orderedColumns.length}`)}</span>
      </button>
      {open && (
        <div className="data-popover-panel" role="dialog" aria-label={L("列显示设置", "Column visibility")}>
          <div className="data-popover-head">
            <span>{L("显隐字段", "Columns")}</span>
            <div className="data-popover-actions">
              <button type="button" className="data-mini-btn" onClick={onResetDefaultCols}>{L("默认", "Default")}</button>
              <button type="button" className="data-mini-btn" onClick={onSelectAllCols}>{L("全选", "All")}</button>
            </div>
          </div>
          <div className="data-popover-list">
            {orderedColumns.map((col) => {
              const checked = visibleColSet.has(col.name);
              return (
                <button key={col.name} type="button" className="data-col-check-row" onClick={() => onToggleColumn(col.name)}>
                  <span className="data-col-check-label">
                    <span className="data-col-check-name">{col.name}</span>
                    {col.type && <span className="data-th-type">{col.type}</span>}
                  </span>
                  <span className={`data-check-box${checked ? " is-checked" : ""}`}>
                    {checked && <Check size={10} strokeWidth={2.6} />}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function DataTablePickerMenu({
  anchorRef,
  open,
  overview,
  selectedTable,
  onToggleOpen,
  onSelect,
}: {
  anchorRef: React.RefObject<HTMLDivElement | null>;
  open: boolean;
  overview: CommonsOverview;
  selectedTable: string;
  onToggleOpen: () => void;
  onSelect: (name: string) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="data-popover-anchor" ref={anchorRef}>
      <button type="button" className="data-table-picker-btn" onClick={onToggleOpen} title={L("切换数据表", "Switch table")}>
        <span className="data-title-code">{selectedTable}</span><ChevronDown size={13} />
      </button>
      {open && (
        <div className="data-popover-panel data-table-popover">
          {overview.tables.map((t) => (
            <button
              key={t.name}
              type="button"
              className={`data-col-check-row${t.name === selectedTable ? " is-active" : ""}`}
              onClick={() => onSelect(t.name)}
            >
              <span className="data-table-name">{t.name}</span>
              <span className="data-table-count">{t.rowCount < 0 ? "!" : t.rowCount}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function DataToolbar({
  overview, selectedTable, activeTableSummary, railOpen, mode,
  searchInput, wrapRows, orderedColumns, displayedColumns, visibleColSet,
  onToggleRail, onSelectTable,
  onChangeMode, onChangeSearch, onClearSearch, onChangeWrapRows,
  onToggleColumn, onResetDefaultCols, onSelectAllCols,
}: DataToolbarProps) {
  const { L } = useI18n();
  const [tableMenuOpen, setTableMenuOpen] = useState(false);
  const [colsMenuOpen, setColsMenuOpen] = useState(false);
  const colsAnchorRef = useRef<HTMLDivElement>(null);
  const tableMenuAnchorRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!colsMenuOpen && !tableMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (colsMenuOpen && colsAnchorRef.current && !colsAnchorRef.current.contains(target)) setColsMenuOpen(false);
      if (tableMenuOpen && tableMenuAnchorRef.current && !tableMenuAnchorRef.current.contains(target)) setTableMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (colsMenuOpen) { e.stopPropagation(); setColsMenuOpen(false); }
      else if (tableMenuOpen) { e.stopPropagation(); setTableMenuOpen(false); }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [colsMenuOpen, tableMenuOpen]);

  return (
    <div className="data-toolbar">
      <div className="data-toolbar-left">
        <button
          type="button" className={`icon-btn${railOpen ? " is-on" : ""}`}
          title={railOpen ? L("收起数据表目录", "Hide tables sidebar") : L("展开数据表目录", "Show tables sidebar")}
          aria-label={railOpen ? L("收起数据表目录", "Hide tables sidebar") : L("展开数据表目录", "Show tables sidebar")}
          onClick={onToggleRail}
        >
          <PanelLeft size={15} />
        </button>

        {railOpen ? (
          <span className="data-title-code" title={selectedTable}>{selectedTable}</span>
        ) : (
          <DataTablePickerMenu
            anchorRef={tableMenuAnchorRef} open={tableMenuOpen} overview={overview} selectedTable={selectedTable}
            onToggleOpen={() => setTableMenuOpen((v) => !v)}
            onSelect={(name) => { setTableMenuOpen(false); setColsMenuOpen(false); onSelectTable(name); }}
          />
        )}

        {activeTableSummary && (
          <span className="data-meta">{activeTableSummary.rowCount >= 0 ? L(`${activeTableSummary.rowCount} 行`, `${activeTableSummary.rowCount} rows`) : L("异常", "Error")}</span>
        )}

        <div className="seg seg-sm seg-quiet" role="tablist" aria-label={L("视图模式", "View mode")}>
          <button type="button" role="tab" aria-selected={mode === "data"} className={`seg-btn${mode === "data" ? " is-active" : ""}`} onClick={() => onChangeMode("data")}>{L("数据", "Data")}</button>
          <button type="button" role="tab" aria-selected={mode === "schema"} className={`seg-btn${mode === "schema" ? " is-active" : ""}`} onClick={() => onChangeMode("schema")}>{L("结构", "Schema")}</button>
        </div>
      </div>

      {mode === "data" && (
        <div className="data-toolbar-right">
          <SearchField variant="subtle" size="sm" className="data-row-search" value={searchInput} onChange={onChangeSearch} onClear={onClearSearch} placeholder={L("搜本表内容...", "Search rows…")} ariaLabel={L("搜本表内容", "Search rows")} />
          <div className="seg seg-sm seg-quiet" role="group" aria-label={L("行高显示", "Row density")}>
            <button type="button" className={`seg-btn${!wrapRows ? " is-active" : ""}`} onClick={() => onChangeWrapRows(false)} title={L("单行紧凑显示", "Single-line compact view")}>{L("紧凑", "Compact")}</button>
            <button type="button" className={`seg-btn${wrapRows ? " is-active" : ""}`} onClick={() => onChangeWrapRows(true)} title={L("长文本双行折行显示", "Wrap long text across two lines")}>{L("双行折行", "Wrap")}</button>
          </div>
          <DataColumnVisibilityMenu
            anchorRef={colsAnchorRef} open={colsMenuOpen} orderedColumns={orderedColumns}
            displayedColumns={displayedColumns} visibleColSet={visibleColSet}
            onToggleOpen={() => setColsMenuOpen((v) => !v)} onToggleColumn={onToggleColumn}
            onResetDefaultCols={onResetDefaultCols} onSelectAllCols={onSelectAllCols}
          />
        </div>
      )}
    </div>
  );
}
