import type { LibraryMcpObservation } from "../../lib/api/library";

export function canDisableObservationRow(row: LibraryMcpObservation): boolean {
  return Boolean(row.inLibrary && row.disabled && !row.builtin);
}

export function sourceStateTags(row: LibraryMcpObservation, L: (zh: string, en: string) => string) {
  const has = (state: string) => row.states.includes(state);
  const tags: { label: string; warn: boolean }[] = [];
  function add(label: string, warn = false) {
    tags.push({ label, warn });
  }
  if (!row.inLibrary) {
    if (has("external_unverified")) add(L("外部配置 · 本轮状态未核实", "External config · session status unverified"));
    return tags;
  }
  if (row.disabled && has("external_present")) {
    add(L("猫咖已停用 · 仍在外部配置", "Disabled here · configured externally"), true);
    if (has("external_still_enabled")) add(L("本轮可能仍可用", "May still be available"), true);
  }
  if (has("external_unverified")) add(L("本轮状态未核实", "Session status unverified"));
  else if (has("external_differs_from_library")) add(L("与库内配置不同", "Differs from library"), true);
  else if (has("library_enabled_but_absent")) add(L("库内已启用 · 外部未检出", "Enabled here · not found externally"));
  return tags;
}
