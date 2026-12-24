import type { PluginUpdateCheckItem, PluginUpdateResult } from "./api";

type Translate = (zh: string, en: string) => string;

export function availablePluginIds(updates: Record<string, PluginUpdateCheckItem>) {
  return Object.values(updates).filter((item) => item.updateAvailable).map((item) => item.id);
}

export function needsPluginReinstall(
  item?: Pick<PluginUpdateCheckItem, "checkable" | "sourceType">,
): boolean {
  return item?.checkable === false && item.sourceType !== "bundled";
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
  succeeded: { name: string; version: string }[];
  failed: { name: string; error: string }[];
  pending: number;
}

export function shouldApplyPluginRevision(currentRev: number, nextRev?: number): boolean {
  return typeof nextRev !== "number" || nextRev >= currentRev;
}

export function discoverInstallNotice(batch: DiscoverInstallBatch, L: Translate) {
  const { succeeded, failed, pending } = batch;
  const suffix = pending > 0
    ? L(`（还有 ${pending} 个安装中…）`, ` (${pending} still installing…)`)
    : "";

  if (failed.length === 0) {
    if (succeeded.length === 1) {
      const only = succeeded[0];
      return {
        kind: "ok" as const,
        text: L(`已安装 ${only.name} (v${only.version})`, `Installed ${only.name} (v${only.version})`) + suffix,
      };
    }
    const namesZh = succeeded.map((s) => s.name).join("、");
    const namesEn = succeeded.map((s) => s.name).join(", ");
    return {
      kind: "ok" as const,
      text: L(`已安装 ${succeeded.length} 个插件：${namesZh}`, `Installed ${succeeded.length} plugins: ${namesEn}`) + suffix,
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
