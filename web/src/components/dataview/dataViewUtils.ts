import type { CommonsCell, CommonsColumn, CommonsOverview } from "../../lib/api";
import { tr } from "../../lib/i18n.ts";

export type StatusTone = "green" | "amber" | "danger" | "neutral";

const GREEN_STATUSES = new Set([
  "passed",
  "approved",
  "done",
  "success",
  "active",
  "completed",
  "ok",
  "enabled",
  "healthy",
]);

const AMBER_STATUSES = new Set([
  "local_prep",
  "running",
  "pending",
  "in_progress",
  "queued",
  "paused",
  "warning",
  "waiting",
]);

const DANGER_STATUSES = new Set([
  "falsified",
  "rejected",
  "failed",
  "error",
  "stopped",
  "cancelled",
  "canceled",
]);

const LONG_TEXT_COL_RE =
  /^(title|hypothesis|falsification_gate|notes|situation|did|should|purpose|content|description|summary|body|message|details|reason|prompt|result)$/i;

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes >= 10240 ? 0 : 1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatUpdatedTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return tr(`今天 ${hh}:${mm}`, `Today ${hh}:${mm}`);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${m}-${day} ${hh}:${mm}`;
}

export function tildePath(p?: string): string {
  if (!p) return "";
  return p.replace(/^\/Users\/[^/]+(?=\/|$)/, "~").replace(/^\/home\/[^/]+(?=\/|$)/, "~");
}

export function getStatusTone(colName: string, value: unknown): StatusTone | null {
  if (!/^(status|state)$/i.test(colName)) return null;
  if (typeof value !== "string") return null;
  const norm = value.trim().toLowerCase();
  if (!norm || norm.length > 28 || norm.includes("\n")) return null;
  if (GREEN_STATUSES.has(norm)) return "green";
  if (AMBER_STATUSES.has(norm)) return "amber";
  if (DANGER_STATUSES.has(norm)) return "danger";
  return "neutral";
}

export function statusToneClass(tone: StatusTone): string {
  switch (tone) {
    case "green":
      return "data-status-green";
    case "amber":
      return "data-status-amber";
    case "danger":
      return "data-status-danger";
    default:
      return "data-status-neutral";
  }
}

export type ParsedJson =
  | { kind: "array"; items: unknown[]; pretty: string }
  | { kind: "object"; obj: Record<string, unknown>; pretty: string };

export function parseJsonValue(v: unknown): ParsedJson | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (s.length < 2) return null;
  if (!(s.startsWith("{") && s.endsWith("}")) && !(s.startsWith("[") && s.endsWith("]"))) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(s);
    if (Array.isArray(parsed)) {
      return { kind: "array", items: parsed, pretty: JSON.stringify(parsed, null, 2) };
    }
    if (parsed && typeof parsed === "object") {
      return {
        kind: "object",
        obj: parsed as Record<string, unknown>,
        pretty: JSON.stringify(parsed, null, 2),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function summarizeTruncatedJsonCell(str: string): { kind: "array" | "object"; label: string } | null {
  const s = str.trim();
  if (s.startsWith("[")) {
    const matches = s.match(/"(?:\\.|[^"\\])*"/g);
    const countLabel =
      matches && matches.length > 0
        ? tr(`${matches.length}+ 项`, `${matches.length}+ items`)
        : tr("数组 […]", "Array […]");
    return { kind: "array", label: countLabel };
  }
  if (s.startsWith("{")) {
    const firstKey = s.match(/^\{\s*"([^"]+)"/)?.[1];
    return { kind: "object", label: firstKey ? `JSON · ${firstKey}…` : "JSON {…}" };
  }
  return null;
}

export function looksLikeMarkdown(v: unknown): boolean {
  if (typeof v !== "string") return false;
  if (v.length < 32) return false;
  return (
    /(^|\n)#{1,6}\s+/.test(v) ||
    /(^|\n)[-*]\s+/.test(v) ||
    /```/.test(v) ||
    /\*\*[^*\n]+\*\*/.test(v) ||
    /`[^`\n]+`/.test(v)
  );
}

export function identifyKeyColumns(columns: CommonsColumn[]): {
  codeCol?: string;
  statusCol?: string;
  titleCol?: string;
  ownerCol?: string;
} {
  const find = (pred: (c: CommonsColumn) => boolean) => columns.find(pred)?.name;

  const codeCol =
    find((c) => /(_code|^code|^slug|^session_name)$/i.test(c.name)) ??
    find((c) => c.pk) ??
    columns[0]?.name;
  const statusCol = find((c) => /^(status|state)$/i.test(c.name));
  const titleCol = find((c) =>
    /^(title|name|situation|subject|purpose|summary|content)$/i.test(c.name),
  );
  const ownerCol = find((c) =>
    /^(owner|author|requester|agent_name|assignee)$/i.test(c.name),
  );

  return { codeCol, statusCol, titleCol, ownerCol };
}

export function orderColumnsForDisplay(columns: CommonsColumn[]): CommonsColumn[] {
  const { codeCol, statusCol, titleCol, ownerCol } = identifyKeyColumns(columns);
  const priorityNames = [codeCol, statusCol, titleCol, ownerCol].filter(
    (n): n is string => Boolean(n),
  );
  const picked = new Set<string>();
  const out: CommonsColumn[] = [];

  for (const name of priorityNames) {
    if (picked.has(name)) continue;
    const col = columns.find((c) => c.name === name);
    if (col) {
      out.push(col);
      picked.add(name);
    }
  }
  for (const col of columns) {
    if (!picked.has(col.name)) {
      out.push(col);
      picked.add(col.name);
    }
  }
  return out;
}

const DEFAULT_MAX_VISIBLE_COLS = 8;

export function pickDefaultVisibleCols(orderedCols: CommonsColumn[]): Set<string> {
  if (orderedCols.length <= DEFAULT_MAX_VISIBLE_COLS) {
    return new Set(orderedCols.map((c) => c.name));
  }

  const { codeCol, statusCol, titleCol, ownerCol } = identifyKeyColumns(orderedCols);
  const chosen = new Set<string>();
  const tryAdd = (name?: string) => {
    if (!name || chosen.size >= DEFAULT_MAX_VISIBLE_COLS) return;
    if (orderedCols.some((c) => c.name === name)) chosen.add(name);
  };

  tryAdd(codeCol);
  tryAdd(statusCol);
  tryAdd(titleCol);
  tryAdd(ownerCol);

  const secondaryPriority =
    /^(hypothesis|should|purpose|gpu_type|stage|budget_hours|est_cu|arms_json|tags|notes|updated_at|day|occurrence_count)$/i;
  for (const c of orderedCols) {
    if (chosen.size >= DEFAULT_MAX_VISIBLE_COLS) break;
    if (secondaryPriority.test(c.name)) {
      chosen.add(c.name);
    }
  }

  // Avoid showing redundant raw `id` when a human code column is already primary.
  const hasSeparateCode = codeCol && codeCol !== "id";
  for (const c of orderedCols) {
    if (chosen.size >= DEFAULT_MAX_VISIBLE_COLS) break;
    if (hasSeparateCode && c.name === "id") continue;
    if (c.name === "created_at" && orderedCols.some((x) => x.name === "updated_at")) continue;
    chosen.add(c.name);
  }

  return chosen;
}

export function isLongTextColumn(colName: string, sampleVal?: unknown): boolean {
  if (LONG_TEXT_COL_RE.test(colName)) return true;
  if (typeof sampleVal === "string") {
    return sampleVal.length > 36 || sampleVal.includes("\n");
  }
  return false;
}

export interface DrawerFieldItem {
  col: CommonsColumn;
  cell: CommonsCell | undefined;
  parsedJson: ParsedJson | null;
  isMd: boolean;
}

export function classifyDrawerFields(
  columns: CommonsColumn[],
  cells: CommonsCell[],
): { scalarFields: DrawerFieldItem[]; richFields: DrawerFieldItem[] } {
  const scalarFields: DrawerFieldItem[] = [];
  const richFields: DrawerFieldItem[] = [];

  columns.forEach((col, idx) => {
    const cell = cells[idx];
    if (!cell || (!cell.isBlob && (cell.value === null || cell.value === undefined))) {
      scalarFields.push({ col, cell, parsedJson: null, isMd: false });
      return;
    }
    if (cell.isBlob) {
      richFields.push({ col, cell, parsedJson: null, isMd: false });
      return;
    }
    const rawStr = String(cell.value);
    const parsedJson = parseJsonValue(rawStr);
    const isMd = !parsedJson && looksLikeMarkdown(rawStr);
    const isRich = Boolean(parsedJson) || isMd || isLongTextColumn(col.name, rawStr);
    const item: DrawerFieldItem = { col, cell, parsedJson, isMd };
    if (isRich) {
      richFields.push(item);
    } else {
      scalarFields.push(item);
    }
  });

  return { scalarFields, richFields };
}

/** Whether one refresh round may claim success: every request it needed came back and was applied. */
export function refreshSucceeded(round: {
  mode: "data" | "schema";
  selectedTable: string;
  overview: CommonsOverview | null;
  rowsOk: boolean;
}): boolean {
  if (!round.overview || !round.rowsOk) return false;
  const { tables } = round.overview;
  // The selected table is gone (or none was picked yet): another table is loading its rows outside this round.
  return round.mode === "schema" || tables.length === 0 || tables.some((t) => t.name === round.selectedTable);
}

/**
 * How a read failure shows in the page header. `stale` is the reason to show next to content kept
 * from the last successful read; `blank` means nothing could be kept and the panel explains it instead.
 */
export function describeReadFailure(state: {
  mode: "data" | "schema";
  selectedTable: string;
  hasOverview: boolean;
  overviewErr: string | null;
  hasRows: boolean;
  rowsErr: string | null;
}): { stale: string | null; blank: boolean } {
  const rowsErr = state.mode === "data" && state.selectedTable ? state.rowsErr : null;
  const stale = state.hasOverview ? state.overviewErr ?? (state.hasRows ? rowsErr : null) : null;
  return { stale, blank: !stale && Boolean(state.overviewErr ?? rowsErr) };
}
