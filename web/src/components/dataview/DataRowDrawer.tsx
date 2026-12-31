import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { CommonsCell, CommonsColumn, CommonsRow, CommonsRowDetail, CommonsRowsPage } from "../../lib/api";
import { formatLocaleTag, useI18n } from "../../lib/i18n";
import { classifyDrawerFields, formatBytes } from "./dataViewUtils";
import { MarkdownContent } from "../markdown/MarkdownContent";
import { DEFAULT_DRAWER_HEIGHT, renderStatusPill, renderStructuredObject } from "./dataCellRenderers";

export interface DataRowDrawerProps {
  selectedTable: string;
  selectedRowKey: string;
  selectedRowIndex: number;
  selectedRowFromPage: CommonsRow | null;
  rowsPage: CommonsRowsPage | null;
  fallbackColumns: CommonsColumn[];
  rowDetail: CommonsRowDetail | null;
  rowDetailLoading: boolean;
  keyCols: { codeCol?: string; titleCol?: string; statusCol?: string };
  copiedKey: string | null;
  onSelectRowKey: (rowKey: string) => void;
  onClose: () => void;
  onCopy: (key: string, text: string) => void;
}

function DataRichFieldCard({
  fieldKey, col, cell, parsedJson, isMd, showRaw, copied, onToggleRaw, onCopy,
}: {
  fieldKey: string;
  col: CommonsColumn;
  cell?: CommonsCell;
  parsedJson: ReturnType<typeof classifyDrawerFields>["richFields"][number]["parsedJson"];
  isMd: boolean;
  showRaw: boolean;
  copied: boolean;
  onToggleRaw: () => void;
  onCopy: (key: string, text: string) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  if (cell?.isBlob) {
    return (
      <div className="data-detail-card">
        <div className="data-field-head"><span className="data-field-name">{col.name}</span></div>
        <div className="data-field-val">
          <span className="data-cell-blob">
            {L(`二进制 BLOB · ${formatBytes(cell.blobBytes ?? 0)}（只读省略内容）`, `Binary BLOB · ${formatBytes(cell.blobBytes ?? 0)} (content omitted)`)}
          </span>
        </div>
      </div>
    );
  }
  const rawStr = String(cell?.value ?? "");
  const copyVal = parsedJson ? parsedJson.pretty : rawStr;
  return (
    <div className="data-detail-card">
      <div className="data-field-head">
        <span className="data-field-name">{col.name}</span>
        <div className="data-field-actions">
          {(parsedJson || isMd) && (
            <button type="button" className={`data-mini-btn${showRaw ? " is-on" : ""}`} onClick={onToggleRaw}>
              {showRaw ? (isMd ? L("渲染", "Rendered") : L("可视化", "Formatted")) : L("原文", "Raw")}
            </button>
          )}
          <button type="button" className="data-mini-btn" onClick={() => onCopy(fieldKey, copyVal)}>
            {copied ? L("已复制", "Copied") : L("复制", "Copy")}
          </button>
        </div>
      </div>
      {parsedJson && !showRaw ? (
        parsedJson.kind === "array" ? (
          parsedJson.items.length === 0 ? <span className="data-cell-null">[]</span> : (
            <div className="data-chips-wrap">
              {parsedJson.items.map((item, idx) => (
                <span key={idx} className="data-chip">{typeof item === "object" ? JSON.stringify(item) : String(item)}</span>
              ))}
            </div>
          )
        ) : renderStructuredObject(parsedJson.obj, resolvedLocale)
      ) : parsedJson && showRaw ? (
        <pre className="data-field-pre">{parsedJson.pretty}</pre>
      ) : isMd && !showRaw ? (
        <div className="data-field-md"><MarkdownContent content={rawStr} compact /></div>
      ) : isMd && showRaw ? (
        <pre className="data-field-pre">{rawStr}</pre>
      ) : (
        <div className="data-field-val">{rawStr}</div>
      )}
      {cell?.truncated && (
        <div className="data-field-note">
          {L(`内容超长，已截断展示（原文约 ${cell.charCount?.toLocaleString(formatLocaleTag(resolvedLocale))} 字符）`, `Truncated preview (~${cell.charCount?.toLocaleString(formatLocaleTag(resolvedLocale))} chars total)`)}
        </div>
      )}
    </div>
  );
}

function useDataDrawerInteractions(
  rowsPage: CommonsRowsPage | null,
  selectedRowIndex: number,
  onClose: () => void,
  onSelectRowKey: (rowKey: string) => void,
) {
  const [drawerHeight, setDrawerHeight] = useState<number>(DEFAULT_DRAWER_HEIGHT);
  const dragStateRef = useRef<{ startY: number; startH: number } | null>(null);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const st = dragStateRef.current;
      if (!st) return;
      setDrawerHeight(Math.max(168, Math.min(480, st.startH + (st.startY - e.clientY))));
    };
    const onUp = () => { dragStateRef.current = null; };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => { window.removeEventListener("mousemove", onMove); window.removeEventListener("mouseup", onUp); };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (!document.querySelector(".modal-backdrop")) onClose();
        return;
      }
      if (!rowsPage) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const nextRow = rowsPage.rows[selectedRowIndex + (e.key === "ArrowDown" ? 1 : -1)];
        if (nextRow) { e.preventDefault(); onSelectRowKey(nextRow.rowKey); }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [rowsPage, selectedRowIndex, onClose, onSelectRowKey]);

  const startResize = (clientY: number) => {
    dragStateRef.current = { startY: clientY, startH: drawerHeight };
  };

  return { drawerHeight, startResize };
}

export function DataRowDrawer({
  selectedTable, selectedRowKey, selectedRowIndex, selectedRowFromPage, rowsPage, fallbackColumns,
  rowDetail, rowDetailLoading, keyCols, copiedKey, onSelectRowKey, onClose, onCopy,
}: DataRowDrawerProps) {
  const { L } = useI18n();
  const [rawFields, setRawFields] = useState<Record<string, boolean>>({});
  const { drawerHeight, startResize } = useDataDrawerInteractions(rowsPage, selectedRowIndex, onClose, onSelectRowKey);

  const drawerCols: CommonsColumn[] = rowDetail?.columns ?? rowsPage?.columns ?? fallbackColumns;
  const drawerCells: CommonsCell[] = rowDetail?.cells ?? selectedRowFromPage?.cells ?? [];
  const getCellByColName = (name?: string): CommonsCell | undefined => {
    if (!name) return undefined;
    const idx = drawerCols.findIndex((c) => c.name === name);
    return idx >= 0 ? drawerCells[idx] : undefined;
  };
  const drawerCodeCell = getCellByColName(keyCols.codeCol);
  const drawerCodeLabel = drawerCodeCell?.value !== null && drawerCodeCell?.value !== undefined
    ? (keyCols.codeCol === "id" ? `#${String(drawerCodeCell.value)}` : String(drawerCodeCell.value))
    : `#${selectedRowKey}`;
  const drawerStatusCell = getCellByColName(keyCols.statusCol);
  const drawerTitleCell = getCellByColName(keyCols.titleCol);
  const drawerTitleText = drawerTitleCell?.value !== null && drawerTitleCell?.value !== undefined ? String(drawerTitleCell.value) : "";
  const { scalarFields, richFields } = classifyDrawerFields(drawerCols, drawerCells);

  return (
    <section className="data-drawer" style={{ height: `${drawerHeight}px` }} aria-label={L("记录详情", "Row details")}>
      <div className="data-drawer-resizer" title={L("上下拖拽调整详情高度", "Drag to resize detail drawer")} onMouseDown={(e) => { e.preventDefault(); startResize(e.clientY); }} />
      <div className="data-drawer-head">
        <div className="data-drawer-head-left">
          <span className="data-drawer-code">{drawerCodeLabel}</span>
          {keyCols.statusCol && drawerStatusCell && renderStatusPill(keyCols.statusCol, drawerStatusCell.value)}
          {drawerTitleText && <span className="data-drawer-subtitle" title={drawerTitleText}>{drawerTitleText}</span>}
        </div>
        <div className="data-drawer-head-right">
          <button type="button" className="data-mini-btn" disabled={selectedRowIndex <= 0} title={L("上一条（↑）", "Previous row (↑)")} onClick={() => { const prev = rowsPage?.rows[selectedRowIndex - 1]; if (prev) onSelectRowKey(prev.rowKey); }}>
            <ChevronUp size={12} /><span>{L("上一条", "Prev")}</span>
          </button>
          <button type="button" className="data-mini-btn" disabled={!rowsPage || selectedRowIndex >= rowsPage.rows.length - 1} title={L("下一条（↓）", "Next row (↓)")} onClick={() => { const next = rowsPage?.rows[selectedRowIndex + 1]; if (next) onSelectRowKey(next.rowKey); }}>
            <ChevronDown size={12} /><span>{L("下一条", "Next")}</span>
          </button>
          <button type="button" className="icon-btn" title={L("关闭详情（Esc）", "Close details (Esc)")} aria-label={L("关闭详情", "Close details")} onClick={onClose}><X size={15} /></button>
        </div>
      </div>

      <div className="data-drawer-body">
        {rowDetailLoading && !rowDetail && <div className="data-field-note">{L("正在读取完整字段…", "Loading full row…")}</div>}
        {scalarFields.length > 0 && (
          <div className="data-meta-strip">
            {scalarFields.map(({ col, cell }) => {
              const isNull = !cell || (!cell.isBlob && (cell.value === null || cell.value === undefined));
              const statusEl = !isNull ? renderStatusPill(col.name, cell?.value) : null;
              return (
                <div key={col.name} className="data-meta-kv">
                  <span className="data-meta-k">{col.name}</span>
                  {isNull ? <span className="data-cell-null">NULL</span> : statusEl || <span className="data-meta-v">{String(cell?.value)}</span>}
                </div>
              );
            })}
          </div>
        )}
        {richFields.length > 0 && (
          <div className="data-drawer-grid">
            {richFields.map(({ col, cell, parsedJson, isMd }) => {
              const fieldKey = `${selectedTable}::${selectedRowKey}::${col.name}`;
              return (
                <DataRichFieldCard
                  key={col.name} fieldKey={fieldKey} col={col} cell={cell} parsedJson={parsedJson} isMd={isMd}
                  showRaw={Boolean(rawFields[fieldKey])} copied={copiedKey === fieldKey}
                  onToggleRaw={() => setRawFields((prev) => ({ ...prev, [fieldKey]: !prev[fieldKey] }))}
                  onCopy={onCopy}
                />
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
