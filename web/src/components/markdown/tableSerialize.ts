import { extractCleanElementText } from "../../lib/selectionText.ts";

export type TableAlign = "left" | "center" | "right" | null;

export interface ExtractedTable {
  headers: string[];
  alignments: TableAlign[];
  rows: string[][];
}

export function normalizeTableCellText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function parseCellAlign(cell: Element): TableAlign {
  const inline = (cell as HTMLElement).style?.textAlign?.toLowerCase();
  const attr = cell.getAttribute("align")?.toLowerCase();
  const val = inline || attr || "";
  if (val === "center" || val === "right" || val === "left") return val;
  return null;
}

function readRowCells(tr: Element): string[] {
  const cells = Array.from(tr.children).filter(
    (el) => el.tagName === "TH" || el.tagName === "TD",
  );
  return cells.map((cell) => {
    const text = extractCleanElementText(cell);
    return normalizeTableCellText(text);
  });
}

export function extractTableFromElement(tableEl: HTMLTableElement): ExtractedTable {
  const headRows = Array.from(tableEl.querySelectorAll("thead > tr"));
  const bodyRows = Array.from(tableEl.querySelectorAll("tbody > tr"));

  let headerTr: Element | undefined = headRows[0];
  let dataTrs = bodyRows;

  if (!headerTr) {
    const allTrs = Array.from(tableEl.querySelectorAll("tr"));
    if (allTrs.length > 0) {
      headerTr = allTrs[0];
      dataTrs = allTrs.slice(1);
    }
  }

  const headers = headerTr ? readRowCells(headerTr) : [];
  const alignments: TableAlign[] = headerTr
    ? Array.from(headerTr.children)
        .filter((el) => el.tagName === "TH" || el.tagName === "TD")
        .map(parseCellAlign)
    : [];

  const rows = dataTrs.map(readRowCells);
  return { headers, alignments, rows };
}

function escapeMarkdownCell(text: string): string {
  return text.replace(/\|/g, "\\|");
}

function alignSeparator(align: TableAlign): string {
  if (align === "center") return ":---:";
  if (align === "right") return "---:";
  if (align === "left") return ":---";
  return "---";
}

export function serializeTableMarkdown(table: ExtractedTable): string {
  const colCount = Math.max(
    table.headers.length,
    ...table.rows.map((r) => r.length),
  );
  if (colCount === 0) return "";

  const padRow = (cells: string[]): string[] => {
    const out: string[] = [];
    for (let i = 0; i < colCount; i++) {
      out.push(escapeMarkdownCell(cells[i] ?? ""));
    }
    return out;
  };

  const lines: string[] = [];
  const headerCells = padRow(table.headers);
  lines.push(`| ${headerCells.join(" | ")} |`);

  const sepCells: string[] = [];
  for (let i = 0; i < colCount; i++) {
    sepCells.push(alignSeparator(table.alignments[i] ?? null));
  }
  lines.push(`| ${sepCells.join(" | ")} |`);

  for (const row of table.rows) {
    lines.push(`| ${padRow(row).join(" | ")} |`);
  }

  return lines.join("\n");
}

export interface TableScrollState {
  left: boolean;
  right: boolean;
  scrollWidth: number;
}

export function computeTableScrollState(
  scrollLeft: number,
  clientWidth: number,
  scrollWidth: number,
): TableScrollState {
  const overflowX = scrollWidth - clientWidth > 2;
  return {
    left: overflowX && scrollLeft > 2,
    right: overflowX && scrollLeft + clientWidth < scrollWidth - 2,
    scrollWidth: overflowX ? Math.ceil(scrollWidth) : 0,
  };
}

export function serializeTableTsv(table: ExtractedTable): string {
  const lines: string[] = [];
  if (table.headers.length > 0) {
    lines.push(table.headers.map((c) => c.replace(/\t/g, " ")).join("\t"));
  }
  for (const row of table.rows) {
    lines.push(row.map((c) => c.replace(/\t/g, " ")).join("\t"));
  }
  return lines.join("\n");
}
