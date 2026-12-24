export type DiffViewMode = "unified" | "side-by-side";

export interface ParsedDiffLine {
  kind: "meta" | "hunk" | "add" | "del" | "ctx";
  oldLine: string;
  newLine: string;
  text: string;
}

export function parseUnifiedDiff(raw: string): ParsedDiffLine[] {
  if (!raw) return [];
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const out: ParsedDiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;

  for (const line of lines) {
    if (line.startsWith("@@ ")) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (m) {
        oldNo = Number.parseInt(m[1], 10);
        newNo = Number.parseInt(m[2], 10);
      }
      inHunk = true;
      out.push({ kind: "hunk", oldLine: "", newLine: "", text: line });
      continue;
    }
    if (!inHunk) {
      if (
        line.startsWith("diff --git ") ||
        line.startsWith("index ") ||
        line.startsWith("--- ") ||
        line.startsWith("+++ ") ||
        line.startsWith("new file mode") ||
        line.startsWith("deleted file mode")
      ) {
        out.push({ kind: "meta", oldLine: "", newLine: "", text: line });
        continue;
      }
    }
    if (line.startsWith("+")) {
      out.push({ kind: "add", oldLine: "", newLine: String(newNo++), text: line });
    } else if (line.startsWith("-")) {
      out.push({ kind: "del", oldLine: String(oldNo++), newLine: "", text: line });
    } else if (line.startsWith("\\")) {
      out.push({ kind: "meta", oldLine: "", newLine: "", text: line });
    } else {
      out.push({
        kind: "ctx",
        oldLine: oldNo > 0 ? String(oldNo++) : "",
        newLine: newNo > 0 ? String(newNo++) : "",
        text: line,
      });
    }
  }
  return out;
}

export type SideBySideCellKind = "ctx" | "add" | "del" | "empty";

export interface SideBySideCell {
  kind: SideBySideCellKind;
  lineNo: string;
  text: string;
}

export type SideBySideRow =
  | { kind: "meta"; text: string }
  | { kind: "hunk"; text: string }
  | { kind: "ctx"; old: SideBySideCell; new: SideBySideCell }
  | { kind: "change"; old: SideBySideCell; new: SideBySideCell };

function changedLineContent(text: string): string {
  return text.slice(1);
}

function contextLineContent(text: string): string {
  return text.startsWith(" ") ? text.slice(1) : text;
}

export function buildSideBySideRows(parsed: ParsedDiffLine[]): SideBySideRow[] {
  const rows: SideBySideRow[] = [];
  let i = 0;

  while (i < parsed.length) {
    const line = parsed[i];
    if (line.kind === "meta" || line.kind === "hunk") {
      rows.push({ kind: line.kind, text: line.text });
      i += 1;
      continue;
    }
    if (line.kind === "ctx") {
      const text = contextLineContent(line.text);
      rows.push({
        kind: "ctx",
        old: { kind: "ctx", lineNo: line.oldLine, text },
        new: { kind: "ctx", lineNo: line.newLine, text },
      });
      i += 1;
      continue;
    }

    // Pair deletions and additions line-by-line within one contiguous change block.
    // "\ No newline at end of file" markers are kept with the block instead of
    // splitting a deletion/addition run into two half-empty blocks.
    const deletes: ParsedDiffLine[] = [];
    const adds: ParsedDiffLine[] = [];
    const markers: ParsedDiffLine[] = [];
    while (i < parsed.length) {
      const current = parsed[i];
      if (current.kind === "del") {
        deletes.push(current);
        i += 1;
      } else if (current.kind === "add") {
        adds.push(current);
        i += 1;
      } else if (current.kind === "meta" && current.text.startsWith("\\")) {
        markers.push(current);
        i += 1;
      } else {
        break;
      }
    }

    const pairCount = Math.max(deletes.length, adds.length);
    for (let j = 0; j < pairCount; j += 1) {
      const deleted = deletes[j];
      const added = adds[j];
      rows.push({
        kind: "change",
        old: deleted
          ? {
              kind: "del",
              lineNo: deleted.oldLine,
              text: changedLineContent(deleted.text),
            }
          : { kind: "empty", lineNo: "", text: "" },
        new: added
          ? {
              kind: "add",
              lineNo: added.newLine,
              text: changedLineContent(added.text),
            }
          : { kind: "empty", lineNo: "", text: "" },
      });
    }
    for (const marker of markers) {
      rows.push({ kind: "meta", text: marker.text });
    }
  }

  return rows;
}
