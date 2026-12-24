import { ChevronDown, ChevronUp } from "lucide-react";
import type { CommonsColumn, CommonsRowsPage } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { PAGE_SIZE, renderGridCell } from "./dataCellRenderers";

export interface DataRowsGridProps {
  displayedColumns: CommonsColumn[];
  colIndexByName: Map<string, number>;
  keyCols: { codeCol?: string; titleCol?: string; statusCol?: string };
  rowsPage: CommonsRowsPage | null;
  rowsLoading: boolean;
  debouncedQuery: string;
  sortCol: string;
  sortDir: "asc" | "desc";
  wrapRows: boolean;
  selectedRowKey: string | null;
  offset: number;
  onSort: (colName: string) => void;
  onSelectRow: (rowKey: string | null) => void;
  onChangeOffset: (updater: (prev: number) => number) => void;
}

function DataGridFooter({
  rowsPage,
  debouncedQuery,
  offset,
  onChangeOffset,
}: {
  rowsPage: CommonsRowsPage | null;
  debouncedQuery: string;
  offset: number;
  onChangeOffset: (updater: (prev: number) => number) => void;
}) {
  const { L } = useI18n();
  const totalRows = rowsPage?.totalRows ?? 0;
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(totalRows / PAGE_SIZE));
  const rangeStart = totalRows === 0 ? 0 : offset + 1;
  const rangeEnd = Math.min(offset + (rowsPage?.rows.length ?? 0), totalRows);

  return (
    <div className="data-footer">
      <span>
        {totalRows === 0
          ? L("共 0 行", "0 rows")
          : L(`显示 ${rangeStart}–${rangeEnd} / 共 ${totalRows} 行`, `Showing ${rangeStart}–${rangeEnd} of ${totalRows} rows`)}
        {debouncedQuery && rowsPage ? L(`（全表 ${rowsPage.tableRows} 行）`, ` (${rowsPage.tableRows} total)`) : ""}
        {L(" · 首列冻结 · 点击行展开底部详情", " · First column pinned · Click row for details")}
      </span>
      <div className="data-pager">
        <button
          type="button"
          className="data-pager-btn"
          disabled={offset <= 0}
          onClick={() => onChangeOffset((o) => Math.max(0, o - PAGE_SIZE))}
        >
          {L("上一页", "Previous")}
        </button>
        <span>
          {currentPage} / {totalPages}
        </span>
        <button
          type="button"
          className="data-pager-btn"
          disabled={offset + PAGE_SIZE >= totalRows}
          onClick={() => onChangeOffset((o) => o + PAGE_SIZE)}
        >
          {L("下一页", "Next")}
        </button>
      </div>
    </div>
  );
}

export function DataRowsGrid({
  displayedColumns,
  colIndexByName,
  keyCols,
  rowsPage,
  rowsLoading,
  debouncedQuery,
  sortCol,
  sortDir,
  wrapRows,
  selectedRowKey,
  offset,
  onSort,
  onSelectRow,
  onChangeOffset,
}: DataRowsGridProps) {
  const { L, resolvedLocale } = useI18n();

  return (
    <>
      <div className="data-table-scroll">
        <table className="data-grid">
          <thead>
            <tr>
              {displayedColumns.map((col, idx) => {
                const isSorted = sortCol === col.name;
                return (
                  <th
                    key={col.name}
                    className={idx === 0 ? "data-sticky-col" : undefined}
                    onClick={() => onSort(col.name)}
                  >
                    <span className="data-th-inner">
                      <span>{col.name}</span>
                      {col.type && <span className="data-th-type">{col.type}</span>}
                      {isSorted && (sortDir === "asc" ? <ChevronUp size={12} /> : <ChevronDown size={12} />)}
                    </span>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rowsLoading && !rowsPage ? (
              <tr>
                <td colSpan={Math.max(1, displayedColumns.length)} className="data-table-empty-cell">
                  {L("正在加载…", "Loading…")}
                </td>
              </tr>
            ) : !rowsPage || rowsPage.rows.length === 0 ? (
              <tr>
                <td colSpan={Math.max(1, displayedColumns.length)} className="data-table-empty-cell">
                  {debouncedQuery
                    ? L(`没有匹配「${debouncedQuery}」的记录`, `No rows matching “${debouncedQuery}”`)
                    : L("当前表暂无记录", "No rows in this table")}
                </td>
              </tr>
            ) : (
              rowsPage.rows.map((row) => {
                const isSelected = selectedRowKey === row.rowKey;
                return (
                  <tr
                    key={row.rowKey}
                    className={`data-row${isSelected ? " is-selected" : ""}`}
                    onClick={() => onSelectRow(isSelected ? null : row.rowKey)}
                  >
                    {displayedColumns.map((col, idx) => {
                      const rawIdx = colIndexByName.get(col.name) ?? -1;
                      const cell = rawIdx >= 0 ? row.cells[rawIdx] : undefined;
                      return (
                        <td key={col.name} className={idx === 0 ? "data-sticky-col" : undefined}>
                          {renderGridCell(
                            col,
                            cell,
                            wrapRows,
                            col.name === keyCols.titleCol,
                            col.name === keyCols.codeCol,
                            resolvedLocale,
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      <DataGridFooter
        rowsPage={rowsPage}
        debouncedQuery={debouncedQuery}
        offset={offset}
        onChangeOffset={onChangeOffset}
      />
    </>
  );
}
