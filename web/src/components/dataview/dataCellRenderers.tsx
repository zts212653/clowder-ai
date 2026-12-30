import type { CommonsCell, CommonsColumn, Locale } from "../../lib/api";
import { tr } from "../../lib/i18n";
import { VIEW_CACHE_KEYS } from "../../lib/viewCache";
import {
  formatBytes,
  getStatusTone,
  isLongTextColumn,
  parseJsonValue,
  pickDefaultVisibleCols,
  statusToneClass,
  summarizeTruncatedJsonCell,
} from "./dataViewUtils";

export const PAGE_SIZE = 50;
export const RAIL_STORAGE_KEY = "clowder.data.railOpen";
export const WRAP_STORAGE_KEY = "clowder.data.wrapRows";
const COLS_STORAGE_PREFIX = "clowder.data.cols.";
export const DEFAULT_DRAWER_HEIGHT = 268;

export function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {
    // ignore storage failures
  }
  return fallback;
}

export function readStoredVisibleCols(tableName: string, orderedCols: CommonsColumn[]): Set<string> {
  const validNames = new Set(orderedCols.map((c) => c.name));
  try {
    const raw = window.localStorage.getItem(`${COLS_STORAGE_PREFIX}${tableName}`);
    if (raw) {
      const arr = JSON.parse(raw) as unknown;
      if (Array.isArray(arr)) {
        const filtered = arr.filter((n): n is string => typeof n === "string" && validNames.has(n));
        if (filtered.length > 0) return new Set(filtered);
      }
    }
  } catch {
    // ignore
  }
  return pickDefaultVisibleCols(orderedCols);
}

export function writeStoredVisibleCols(tableName: string, cols: Set<string>): void {
  try {
    window.localStorage.setItem(`${COLS_STORAGE_PREFIX}${tableName}`, JSON.stringify([...cols]));
  } catch {
    // ignore
  }
}

export function commonsRowsCacheKey(
  tableName: string,
  q: string,
  sort: string,
  dir: string,
  offset: number,
): string {
  return `${VIEW_CACHE_KEYS.commonsRowsPrefix}${tableName}|${q}|${sort}|${dir}|${offset}`;
}

export function renderStatusPill(colName: string, value: unknown) {
  const tone = getStatusTone(colName, value);
  if (!tone) return null;
  return (
    <span className={`data-status-badge ${statusToneClass(tone)}`}>
      <span className="data-status-dot" />
      <span>{String(value)}</span>
    </span>
  );
}

export function renderGridCell(
  col: CommonsColumn,
  cell: CommonsCell | undefined,
  keyCols: { codeCol?: string; titleCol?: string },
  wrapRows: boolean,
  locale: Locale,
) {
  if (!cell || (!cell.isBlob && (cell.value === null || cell.value === undefined))) {
    return <span className="data-cell-null">NULL</span>;
  }
  if (cell.isBlob) {
    return <span className="data-cell-blob">BLOB · {formatBytes(cell.blobBytes ?? 0)}</span>;
  }

  const statusPill = renderStatusPill(col.name, cell.value);
  if (statusPill) return statusPill;

  if (typeof cell.value === "number") {
    return <span className="data-cell-num">{String(cell.value)}</span>;
  }

  const str = String(cell.value);
  const parsed = parseJsonValue(str);
  if (parsed) {
    if (parsed.kind === "array") {
      if (parsed.items.length === 0) {
        return <span className="data-cell-null">[]</span>;
      }
      const allShortStrings =
        parsed.items.every((x) => typeof x === "string" && x.length <= 20) &&
        parsed.items.length <= 6;
      if (allShortStrings && /tag/i.test(col.name)) {
        const shown = parsed.items.slice(0, 2);
        const extra = parsed.items.length - shown.length;
        return (
          <span className="data-cell-chips" title={parsed.items.map(String).join(", ")}>
            {shown.map((t, idx) => (
              <span key={`${String(t)}-${idx}`} className="data-chip">
                {String(t)}
              </span>
            ))}
            {extra > 0 && <span className="data-chip-more">+{extra}</span>}
          </span>
        );
      }
      return (
        <span className="data-chip" title={parsed.items.map(String).join(", ")}>
          {tr(`${parsed.items.length} 项`, `${parsed.items.length} items`, locale)}
        </span>
      );
    }

    const keys = Object.keys(parsed.obj);
    if (keys.length === 0) {
      return <span className="data-cell-null">{"{}"}</span>;
    }
    return (
      <span className="data-chip" title={keys.join(", ")}>
        {tr(`${keys.length} 组 · ${keys[0]}`, `${keys.length} keys · ${keys[0]}`, locale)}
      </span>
    );
  }

  if (cell.truncated) {
    const truncSummary = summarizeTruncatedJsonCell(str);
    if (truncSummary) {
      return (
        <span
          className="data-chip"
          title={tr("点击行在底部详情查看完整 JSON", "Click row to inspect full JSON below", locale)}
        >
          {truncSummary.label}
        </span>
      );
    }
  }

  if (col.name === keyCols.codeCol) {
    return <span className="data-cell-code">{str}</span>;
  }

  if (wrapRows && isLongTextColumn(col.name, str)) {
    return (
      <div className={`data-cell-clamp${col.name === keyCols.titleCol ? " is-primary" : " is-muted"}`}>
        {str}
        {cell.truncated && <span className="data-cell-trunc">…</span>}
      </div>
    );
  }

  return (
    <div className="data-cell-nowrap">
      {str}
      {cell.truncated && <span className="data-cell-trunc">…</span>}
    </div>
  );
}

export function renderStructuredObject(obj: Record<string, unknown>, locale: Locale) {
  const entries = Object.entries(obj);
  if (entries.length === 0) {
    return <span className="data-cell-null">{tr("空对象 {}", "Empty object {}", locale)}</span>;
  }
  return (
    <table className="data-metrics-table">
      <tbody>
        {entries.map(([key, val]) => (
          <tr key={key}>
            <th>{key}</th>
            <td>
              {val && typeof val === "object" && !Array.isArray(val) ? (
                <div className="data-metric-pairs">
                  {Object.entries(val as Record<string, unknown>).map(([sk, sv]) => (
                    <span key={sk} className="data-metric-pair">
                      <span className="data-metric-k">{sk}</span>
                      <span className="data-metric-v">
                        {typeof sv === "object" ? JSON.stringify(sv) : String(sv)}
                      </span>
                    </span>
                  ))}
                </div>
              ) : Array.isArray(val) ? (
                <span className="data-cell-json">{val.map(String).join(" · ")}</span>
              ) : (
                <span className="data-cell-num">{String(val)}</span>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
