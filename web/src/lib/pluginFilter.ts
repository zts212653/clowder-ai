import type { DiscoveredPlugin, PluginInfo } from "./api";
import { tr } from "./i18n.ts";

export type PluginOriginFilter = "all" | "official" | "community" | "local";

export interface PluginKindChip {
  kind: string; // "" means All
  label: string;
  count: number;
}

function knownKindLabel(kind: string): string | undefined {
  switch (kind) {
    case "cli-harness":
      return tr("CLI 接入", "CLI Harness");
    case "extension":
      return tr("扩展", "Extension");
    case "event-bridge":
      return tr("事件渠道", "Event Bridge");
    case "usage-probe":
      return tr("用量探针", "Usage Probe");
    case "tool":
      return tr("工具", "Tool");
    default:
      return undefined;
  }
}

const KNOWN_KIND_ORDER = ["cli-harness", "extension", "event-bridge", "usage-probe", "tool"];
const OFFICIAL_REPO_SUBSTR = "zts212653/clowder-ai-plugins";

export function normalizePluginKind(raw?: string): string {
  const k = (raw ?? "").trim().toLowerCase();
  return k || "cli-harness";
}

export function formatPluginKindLabel(kind: string): string {
  const norm = normalizePluginKind(kind);
  return knownKindLabel(norm) ?? norm;
}

export function installedPluginOrigin(p: PluginInfo): Exclude<PluginOriginFilter, "all"> {
  const srcType = (p.sourceType ?? "").toLowerCase();
  if (p.bundled || srcType === "bundled" || srcType === "local" || srcType === "manual" || !p.source) {
    return "local";
  }
  if (p.source.toLowerCase().includes(OFFICIAL_REPO_SUBSTR)) {
    return "official";
  }
  return "community";
}

export function discoveredPluginOrigin(p: DiscoveredPlugin): "official" | "community" {
  if (p.official || (p.repo ?? "").toLowerCase() === OFFICIAL_REPO_SUBSTR) {
    return "official";
  }
  return "community";
}

/**
 * Compute kind chips with counts scoped to the items remaining under other active filters
 * (origin / query / uninstalledOnly), mirroring Magpie's discover & installed filter bars.
 */
export function buildKindChips<T extends { kind?: string }>(items: T[]): PluginKindChip[] {
  const counts = new Map<string, number>();
  for (const it of items) {
    const k = normalizePluginKind(it.kind);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }

  const orderedKinds: string[] = [];
  for (const k of KNOWN_KIND_ORDER) {
    if (counts.has(k) || k === "cli-harness") {
      orderedKinds.push(k);
    }
  }
  const extraKinds = Array.from(counts.keys())
    .filter((k) => !orderedKinds.includes(k))
    .sort();
  orderedKinds.push(...extraKinds);

  const chips: PluginKindChip[] = [{ kind: "", label: tr("全部", "All"), count: items.length }];
  for (const k of orderedKinds) {
    const c = counts.get(k) ?? 0;
    if (c === 0 && items.length > 0 && k !== "cli-harness") continue;
    chips.push({ kind: k, label: formatPluginKindLabel(k), count: c });
  }
  return chips;
}

export function filterInstalledPlugins(
  plugins: PluginInfo[],
  opts: { kind: string; origin: PluginOriginFilter; query?: string },
): { preKind: PluginInfo[]; items: PluginInfo[]; kindChips: PluginKindChip[] } {
  const q = (opts.query ?? "").trim().toLowerCase();
  const preKind = plugins.filter((p) => {
    if (opts.origin !== "all" && installedPluginOrigin(p) !== opts.origin) {
      return false;
    }
    if (q) {
      const hay = `${p.id} ${p.name} ${p.description ?? ""} ${p.source ?? ""} ${p.author ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const kindChips = buildKindChips(preKind);
  const items = opts.kind
    ? preKind.filter((p) => normalizePluginKind(p.kind) === opts.kind)
    : preKind;
  return { preKind, items, kindChips };
}

export function filterDiscoveredPlugins(
  plugins: DiscoveredPlugin[],
  installedIDs: Set<string>,
  opts: { kind: string; origin: string; uninstalledOnly: boolean; query: string },
): { preKind: DiscoveredPlugin[]; items: DiscoveredPlugin[]; kindChips: PluginKindChip[] } {
  const q = opts.query.trim().toLowerCase();
  const preKind = plugins.filter((p) => {
    if (opts.origin.startsWith("source:")) {
      const wantSource = opts.origin.slice("source:".length);
      const gotSource = (p.sourceId || "github").toLowerCase();
      if (gotSource !== wantSource.toLowerCase()) return false;
    } else if (opts.origin !== "all" && discoveredPluginOrigin(p) !== opts.origin) {
      return false;
    }
    if (opts.uninstalledOnly && (installedIDs.has(p.id) || p.installed)) {
      return false;
    }
    if (q) {
      const hay = `${p.id} ${p.name} ${p.description ?? ""} ${p.repo} ${p.author ?? ""} ${p.sourceName ?? ""} ${p.sourceBadge ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const kindChips = buildKindChips(preKind);
  const items = opts.kind
    ? preKind.filter((p) => normalizePluginKind(p.kind) === opts.kind)
    : preKind;
  return { preKind, items, kindChips };
}
