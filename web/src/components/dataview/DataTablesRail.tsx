import { Eye, Table2 } from "lucide-react";
import { useMemo, useRef, useState, type CSSProperties } from "react";
import type { CommonsOverview } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { DATA_RAIL_WIDTH_SPEC } from "../../lib/paneWidth";
import { PaneResizer, useObservedParentWidth, usePersistedPaneWidth } from "../../ui/PaneResizer";
import { formatBytes, formatUpdatedTime } from "./dataViewUtils";
import { SearchField } from "../../ui/SearchField";

/** Below this the whole list is visible at a glance, so a filter would only take up space. */
const TABLE_FILTER_MIN = 9;

export interface DataTablesRailProps {
  overview: CommonsOverview;
  selectedTable: string;
  onSelectTable: (name: string) => void;
}

function DataRailGroup({
  label,
  kind,
  items,
  selectedTable,
  onSelectTable,
}: {
  label?: string;
  kind: "table" | "view";
  items: CommonsOverview["tables"];
  selectedTable: string;
  onSelectTable: (name: string) => void;
}) {
  const { L } = useI18n();
  if (items.length === 0) return null;
  const Icon = kind === "table" ? Table2 : Eye;
  return (
    <>
      {label && <div className="data-group-label">{label}</div>}
      {items.map((t) => (
        <button
          key={t.name}
          type="button"
          className={`data-table-item${t.name === selectedTable ? " is-selected" : ""}`}
          onClick={() => onSelectTable(t.name)}
          title={
            t.error
              ? kind === "table"
                ? L(`${t.name}（读取异常：${t.error}）`, `${t.name} (Read error: ${t.error})`)
                : L(`${t.name}（视图异常：${t.error}）`, `${t.name} (View error: ${t.error})`)
              : L(`${t.name}（${t.rowCount} 行）`, `${t.name} (${t.rowCount} rows)`)
          }
        >
          <Icon size={14} strokeWidth={1.8} />
          <span className="data-table-name">{t.name}</span>
          <span className={`data-table-count${t.rowCount < 0 ? " is-err" : ""}`}>
            {t.rowCount < 0 ? "!" : t.rowCount}
          </span>
        </button>
      ))}
    </>
  );
}

export function DataTablesRail({ overview, selectedTable, onSelectTable }: DataTablesRailProps) {
  const { L } = useI18n();
  const [tableFilter, setTableFilter] = useState("");

  const { filteredTables, filteredViews } = useMemo(() => {
    const list = overview.tables;
    const q = tableFilter.trim().toLowerCase();
    const matched = q ? list.filter((t) => t.name.toLowerCase().includes(q)) : list;
    return {
      filteredTables: matched.filter((t) => t.type === "table"),
      filteredViews: matched.filter((t) => t.type === "view"),
    };
  }, [overview.tables, tableFilter]);

  const grouped = new Set(overview.tables.map((t) => t.type)).size > 1;

  const railRef = useRef<HTMLElement>(null);
  const parentWidth = useObservedParentWidth(railRef);
  const rail = usePersistedPaneWidth(
    DATA_RAIL_WIDTH_SPEC,
    parentWidth > 0 ? Math.floor(parentWidth * 0.45) : undefined,
  );

  return (
    <aside
      ref={railRef}
      className="data-rail"
      style={{ "--pane-w": `${rail.width}px` } as CSSProperties}
      aria-label={L("数据表列表", "Tables list")}
    >
      <PaneResizer
        side="left"
        variant="edge"
        {...rail.resizerProps}
        label={L("调整数据表目录宽度", "Resize tables list")}
      />
      <div className="data-rail-head">
        <span className="data-title">{L("数据表", "Tables")}</span>
      </div>

      {(overview.tables.length >= TABLE_FILTER_MIN || tableFilter) && (
        <div className="data-rail-search">
          <SearchField
            variant="subtle"
            size="sm"
            fullWidth
            value={tableFilter}
            onChange={setTableFilter}
            placeholder={L("筛选表名...", "Filter tables…")}
            ariaLabel={L("筛选表名", "Filter tables")}
          />
        </div>
      )}

      <div className="data-rail-list">
        <DataRailGroup
          label={grouped ? L("表", "Tables") : undefined}
          kind="table"
          items={filteredTables}
          selectedTable={selectedTable}
          onSelectTable={onSelectTable}
        />
        <DataRailGroup
          label={grouped ? L("视图", "Views") : undefined}
          kind="view"
          items={filteredViews}
          selectedTable={selectedTable}
          onSelectTable={onSelectTable}
        />
        {filteredTables.length === 0 && filteredViews.length === 0 && (
          <div className="data-rail-empty">{L("无匹配的数据表", "No matching tables")}</div>
        )}
      </div>

      <div className="data-rail-foot" title={overview.path}>
        <span>workspace.db · {formatBytes(overview.sizeBytes)}</span>
        {overview.updatedAt && (
          <span>
            {L(
              `最近写入 · ${formatUpdatedTime(overview.updatedAt)}`,
              `Updated · ${formatUpdatedTime(overview.updatedAt)}`,
            )}
          </span>
        )}
      </div>
    </aside>
  );
}
