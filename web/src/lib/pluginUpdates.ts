import type { DiscoveredPlugin, PluginInfo, PluginUpdateCheckItem, PluginUpdateResult } from "./api";

type Translate = (zh: string, en: string) => string;

interface ParsedSemver {
  nums: [number, number, number];
  pre: string;
}

function parseNonNegInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) ? n : null;
}

function parsePluginSemver(raw?: string): ParsedSemver | null {
  let s = (raw ?? "").trim().replace(/^[vV]/, "");
  const plus = s.indexOf("+");
  if (plus >= 0) s = s.slice(0, plus);
  let pre = "";
  const dash = s.indexOf("-");
  if (dash >= 0) {
    pre = s.slice(dash + 1);
    s = s.slice(0, dash);
  }
  const parts = s.split(".");
  if (parts.length < 2 || parts.length > 3) return null;
  const nums: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < parts.length; i++) {
    const n = parseNonNegInt(parts[i]);
    if (n === null) return null;
    nums[i] = n;
  }
  return { nums, pre };
}

export function comparePluginSemver(a?: string, b?: string): number | null {
  const sa = parsePluginSemver(a);
  const sb = parsePluginSemver(b);
  if (!sa || !sb) return null;
  for (let i = 0; i < 3; i++) {
    if (sa.nums[i] !== sb.nums[i]) return sa.nums[i] < sb.nums[i] ? -1 : 1;
  }
  if (sa.pre === sb.pre) return 0;
  if (!sa.pre) return 1;
  if (!sb.pre) return -1;
  const pa = sa.pre.split(".");
  const pb = sb.pre.split(".");
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    if (pa[i] === pb[i]) continue;
    const na = parseNonNegInt(pa[i]);
    const nb = parseNonNegInt(pb[i]);
    if (na !== null && nb !== null) return na < nb ? -1 : 1;
    if ((na !== null) !== (nb !== null)) return na !== null ? -1 : 1;
    return pa[i] < pb[i] ? -1 : 1;
  }
  return pa.length < pb.length ? -1 : 1;
}

export function resolveDiscoveredPluginState(
  item: Pick<DiscoveredPlugin, "id" | "version" | "installed" | "installedVersion">,
  installedByID: ReadonlyMap<string, Pick<PluginInfo, "version">>,
  installedLoaded: boolean,
): { installed: boolean; updatable: boolean; currentVersion: string } {
  const local = installedByID.get(item.id);
  const installed = installedLoaded ? Boolean(local) : Boolean(local || item.installed);
  if (!installed) {
    return { installed: false, updatable: false, currentVersion: "" };
  }
  const currentVersion = (local?.version ?? item.installedVersion ?? "").trim();
  const cmp = currentVersion ? comparePluginSemver(item.version, currentVersion) : null;
  return { installed: true, updatable: cmp !== null && cmp > 0, currentVersion };
}

export function isCheckablePlugin(
  plugin: Pick<PluginInfo, "source" | "sourceType">,
): boolean {
  return Boolean(plugin.source && (plugin.sourceType === "git" || plugin.sourceType === "local"));
}

export function indexDiscoveredPluginsByID(
  discoverPlugins?: readonly DiscoveredPlugin[],
): Map<string, DiscoveredPlugin> {
  const byID = new Map<string, DiscoveredPlugin>();
  for (const item of discoverPlugins ?? []) {
    const prev = byID.get(item.id);
    if (!prev) {
      byID.set(item.id, item);
      continue;
    }
    const cmp = comparePluginSemver(item.version, prev.version);
    if (cmp !== null && cmp > 0) {
      byID.set(item.id, item);
    }
  }
  return byID;
}

export function mergePluginUpdatesWithDiscover(
  plugins: readonly PluginInfo[],
  discoverByID: ReadonlyMap<string, DiscoveredPlugin>,
  checkedUpdates: Record<string, PluginUpdateCheckItem>,
): Record<string, PluginUpdateCheckItem> {
  const merged: Record<string, PluginUpdateCheckItem> = { ...checkedUpdates };
  for (const p of plugins) {
    if (p.supersededByBuiltin || merged[p.id]) continue;
    const candidate = discoverByID.get(p.id);
    const cmp = candidate ? comparePluginSemver(candidate.version, p.version) : null;
    if (!candidate || cmp === null || cmp <= 0) continue;
    merged[p.id] = {
      id: p.id,
      currentVersion: p.version,
      latestVersion: candidate.version,
      currentCommit: p.commit,
      sourceType: p.sourceType ?? "",
      source: p.source || candidate.source,
      checkable: true,
      updateAvailable: true,
      changeType: "version",
    };
  }
  return merged;
}

export function availablePluginIds(
  updates: Record<string, PluginUpdateCheckItem>,
  plugins?: readonly PluginInfo[],
) {
  const superseded = plugins
    ? new Set(plugins.filter((p) => p.supersededByBuiltin).map((p) => p.id))
    : null;
  return Object.values(updates)
    .filter((item) => item.updateAvailable && !superseded?.has(item.id))
    .map((item) => item.id);
}

export function needsPluginReinstall(
  item?: Pick<PluginUpdateCheckItem, "checkable">,
): boolean {
  return item?.checkable === false;
}

export function checkNotice(items: PluginUpdateCheckItem[], L: Translate) {
  const available = items.filter((i) => i.updateAvailable).length;
  const failed = items.filter((i) => i.error);
  const skipped = items.filter((i) => needsPluginReinstall(i));
  const parts = [];
  if (available) parts.push(L(`${available} 个插件可更新`, `${available} available`));
  if (failed.length) parts.push(L(`${failed.length} 个检查失败`, `${failed.length} checks failed`));
  if (skipped.length) parts.push(L(`${skipped.length} 个无法自动检查`, `${skipped.length} cannot be checked automatically`));
  return {
    kind: failed.length || skipped.length ? "err" as const : "ok" as const,
    text: parts.join(" · ") || L("已是最新", "Up to date"),
    target: failed[0]?.id ?? skipped[0]?.id,
  };
}

export function updateNotice(results: PluginUpdateResult[], L: Translate) {
  const changed = results.filter((r) => r.status === "updated");
  const failed = results.filter((r) => r.status === "failed");
  const names = changed.map((r) => r.changeType === "content"
    ? L(`${r.name} 内容已更新，仍为 v${r.currentVersion}`, `${r.name} content updated, still v${r.currentVersion}`)
    : `${r.name} v${r.currentVersion} → v${r.latestVersion}`);
  const summary = failed.length
    ? L(`已更新 ${changed.length} 个，${failed.length} 个失败`, `${changed.length} updated, ${failed.length} failed`)
    : changed.length ? L(`已更新 ${changed.length} 个`, `${changed.length} updated`) : L("已是最新", "Up to date");
  return {
    kind: failed.length ? "err" as const : "ok" as const,
    text: [summary, ...names].join(" · "),
    target: failed[0]?.id,
  };
}

export interface DiscoverInstallBatch {
  succeeded: { name: string; version: string; updated?: boolean }[];
  failed: { name: string; error: string }[];
  pending: number;
}

export function shouldApplyPluginRevision(currentRev: number, nextRev?: number): boolean {
  return typeof nextRev !== "number" || nextRev >= currentRev;
}

export function discoverInstallNotice(batch: DiscoverInstallBatch, L: Translate) {
  const { succeeded, failed, pending } = batch;
  const suffix = pending > 0
    ? L(`（还有 ${pending} 个处理中…）`, ` (${pending} still in progress…)`)
    : "";

  if (failed.length === 0) {
    if (succeeded.length === 1) {
      const only = succeeded[0];
      return {
        kind: "ok" as const,
        text: (only.updated
          ? L(`已更新 ${only.name} (v${only.version})`, `Updated ${only.name} (v${only.version})`)
          : L(`已安装 ${only.name} (v${only.version})`, `Installed ${only.name} (v${only.version})`)) + suffix,
      };
    }
    const allUpdated = succeeded.length > 0 && succeeded.every((s) => s.updated);
    const namesZh = succeeded.map((s) => s.name).join("、");
    const namesEn = succeeded.map((s) => s.name).join(", ");
    return {
      kind: "ok" as const,
      text: (allUpdated
        ? L(`已更新 ${succeeded.length} 个插件：${namesZh}`, `Updated ${succeeded.length} plugins: ${namesEn}`)
        : L(`已安装 ${succeeded.length} 个插件：${namesZh}`, `Installed ${succeeded.length} plugins: ${namesEn}`)) + suffix,
    };
  }

  const failDetail = failed.map((f) => L(`${f.name}（${f.error}）`, `${f.name} (${f.error})`)).join(L("；", "; "));
  const okNames = succeeded.map((s) => s.name).join(L("、", ", "));
  const failHead = failed.length === 1 && succeeded.length === 0
    ? L("安装失败：", "Install failed: ")
    : L(`${failed.length} 个安装失败：`, `${failed.length} failed: `);
  const prefix = succeeded.length > 0 ? L(`已安装 ${okNames}；`, `Installed ${okNames}; `) : "";
  return {
    kind: "err" as const,
    text: `${prefix}${failHead}${failDetail}${suffix}`,
  };
}
