import type { TreeEntry } from "../../lib/api";

export type PanelTab = "files" | "works" | "changes" | "running";
export type SortMode = "name" | "modified" | "type";

export function readInitialShowHidden(): boolean {
  try {
    return localStorage.getItem("clowder-fs-show-hidden") === "1";
  } catch {
    return false;
  }
}

export function fileExtOf(name: string): string {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot > 0 ? lower.slice(dot + 1) : "";
}

export function splitRelPath(relPath: string): { fileName: string; dirPart: string } {
  const norm = relPath.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  if (idx < 0) return { fileName: norm, dirPart: "" };
  return { fileName: norm.slice(idx + 1), dirPart: norm.slice(0, idx) };
}

export function normalizeForCompare(p: string): string {
  const norm = p.replace(/\\/g, "/").replace(/\/+$/, "");
  if (/^[A-Za-z]:\//.test(norm) || /^[A-Za-z]:$/.test(norm) || norm.startsWith("//")) {
    return norm.toLowerCase();
  }
  return norm;
}

export function isPathUnderRoot(targetPath: string, rootPath: string): boolean {
  const normTarget = normalizeForCompare(targetPath);
  const normRoot = normalizeForCompare(rootPath);
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`);
}

export function relativeToRoot(targetPath: string, rootPath: string, fallback: string): string {
  const normTarget = targetPath.replace(/\\/g, "/");
  const normRoot = rootPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const cmpTarget = normalizeForCompare(targetPath);
  const cmpRoot = normalizeForCompare(rootPath);
  if (cmpTarget.startsWith(`${cmpRoot}/`)) {
    return normTarget.slice(normRoot.length + 1);
  }
  return fallback;
}

export function sortEntries(entries: TreeEntry[], mode: SortMode): TreeEntry[] {
  return [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    if (mode === "modified") {
      const diff = (b.modTime ?? 0) - (a.modTime ?? 0);
      if (diff !== 0) return diff;
    } else if (mode === "type" && !a.isDir && !b.isDir) {
      const extCmp = fileExtOf(a.name).localeCompare(fileExtOf(b.name));
      if (extCmp !== 0) return extCmp;
    }
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });
}
