import type { AppUpdateViewState } from "./appUpdate.ts";
import { tr } from "./i18n.ts";
import { formatUpdateProgressHeadline } from "./updateProgress.ts";
import { BETA_EXPIRY_DAYS, getBetaExpiryInfo } from "./updateTypes.ts";

export type TitlebarUpdateTone = "update" | "busy" | "warn" | "ready" | "reload" | "error";
export interface TitlebarUpdateView {
  tone: TitlebarUpdateTone;
  label: string;
  short: string;
  hint: string;
  apply: boolean;
}

const tag = (raw?: string) => {
  const v = (raw || "").trim();
  return v ? (/^[vV]/.test(v) ? v : `v${v}`) : "";
};
const flat = (raw?: string) => (raw || "").replace(/\s+/g, " ").trim();

function getBusyLabels(state: string): [string, string] | undefined {
  switch (state) {
    case "downloading":
      return [tr("下载中…", "Downloading…"), tr("正在下载更新", "Downloading update")];
    case "installing":
      return [tr("安装中…", "Installing…"), tr("正在安装更新", "Installing update")];
    case "restarting":
      return [tr("重启中…", "Restarting…"), tr("正在重启切换版本", "Restarting to switch version")];
    default:
      return undefined;
  }
}

/** Pure projection of the shared app-update store onto the titlebar capsule. */
export function projectTitlebarUpdate(update: AppUpdateViewState, nowMs = Date.now()): TitlebarUpdateView | null {
  const { status } = update;
  const latest = tag(status.latestVersion);
  if (update.reloadNeeded) {
    const target = tag(update.reloadVersion);
    return {
      tone: "reload",
      label: target ? tr(`刷新至 ${target}`, `Reload to ${target}`) : tr("刷新页面", "Reload page"),
      short: tr("刷新", "Reload"),
      apply: true,
      hint: target
        ? tr(`服务已更新至 ${target}，点击刷新加载新版本`, `Service updated to ${target}. Click to reload`)
        : tr("服务已更新，点击刷新加载新版本", "Service updated. Click to reload"),
    };
  }
  const busy = getBusyLabels(status.state);
  if (busy) {
    const prog = status.state === "restarting" ? null : formatUpdateProgressHeadline(status);
    if (prog) {
      return {
        tone: prog.tone === "warn" ? "warn" : "busy",
        label: prog.pillLabel,
        short: prog.pillShort,
        apply: false,
        hint: tr(
          `${prog.title}${prog.stats ? `（${prog.stats}）` : ""}，点击查看进度`,
          `${prog.title}${prog.stats ? ` (${prog.stats})` : ""}. Click to view progress`,
        ),
      };
    }
    return {
      tone: "busy",
      label: busy[0],
      short: busy[0],
      apply: false,
      hint: tr(
        `${busy[1]}${latest ? ` ${latest}` : ""}，点击查看进度`,
        `${busy[1]}${latest ? ` ${latest}` : ""}. Click to view progress`,
      ),
    };
  }
  if (status.state === "waiting_idle") {
    return {
      tone: "ready",
      label: tr("新版本就绪", "Update ready"),
      short: tr("就绪", "Ready"),
      apply: false,
      hint: tr(
        `${latest ? `新版本 ${latest} ` : "新版本"}已就绪，点击查看运行中话题，可等空闲或立即重启（自动续接）`,
        `${latest ? `Version ${latest}` : "New version"} is ready. Click to view active topics and wait until idle or restart now (auto-resume)`,
      ),
    };
  }
  if (status.available && status.state === "auth_required") {
    const reason = flat(status.authHint);
    return {
      tone: "warn",
      label: tr("登录以更新", "Sign in to update"),
      short: tr("登录", "Sign in"),
      apply: false,
      hint: reason
        ? tr(`${reason}，点击重新登录并继续更新`, `${reason}. Click to sign in and continue updating`)
        : tr("需要登录后继续更新，点击重新登录", "Sign in required to continue updating. Click to sign in"),
    };
  }
  const actionError = flat(update.actionError);
  if (status.available && (status.state === "error" || actionError)) {
    const reason = actionError || flat(status.error);
    return {
      tone: "error",
      label: tr("更新失败", "Update failed"),
      short: tr("失败", "Failed"),
      apply: false,
      hint: reason
        ? tr(`更新失败：${reason}，点击查看原因并重试`, `Update failed: ${reason}. Click to inspect and retry`)
        : tr("更新失败，点击查看原因并重试", "Update failed. Click to inspect and retry"),
    };
  }
  const betaExpiry = getBetaExpiryInfo(status.currentVersion, status.buildDate, nowMs);
  if (update.autoCheck === false || !status.available) {
    if (betaExpiry?.expired) {
      return {
        tone: "warn",
        label: tr("Beta 已过期", "Beta expired"),
        short: tr("过期", "Expired"),
        apply: false,
        hint: tr(
          `当前 Beta 版已构建 ${betaExpiry.ageDays} 天（超过 ${BETA_EXPIRY_DAYS} 天保质期），点击检查更新`,
          `This beta build is ${betaExpiry.ageDays} days old (past ${BETA_EXPIRY_DAYS}-day window). Click to check for updates`,
        ),
      };
    }
    return null;
  }
  const current = tag(status.currentVersion);
  const canApply = status.canSelfUpdate === true;
  const pair =
    current && latest
      ? tr(`当前版本 ${current} → ${latest}`, `Version ${current} → ${latest}`)
      : latest
        ? tr(`新版本 ${latest}`, `New version ${latest}`)
        : current
          ? tr(`当前版本 ${current}`, `Current version ${current}`)
          : tr("发现可用更新", "Update available");
  return {
    tone: "update",
    label: latest ? tr(`更新 ${latest}`, `Update ${latest}`) : tr("更新", "Update"),
    short: tr("更新", "Update"),
    apply: canApply,
    hint: tr(
      `${pair}，点击${canApply ? "一键下载安装" : "查看更新详情"}`,
      `${pair}. Click to ${canApply ? "download and install" : "view details"}`,
    ),
  };
}

/** Pure visibility rule for the corner app-update pill. */
export function shouldShowAppCornerPill(
  update: AppUpdateViewState,
  hideAppCornerPill = false,
  nowMs = Date.now(),
): boolean {
  if (hideAppCornerPill) return false;
  const { status, reloadNeeded, autoCheck, dismissed } = update;
  const busy =
    status.state === "downloading" ||
    status.state === "installing" ||
    status.state === "restarting";
  const betaExpired = Boolean(getBetaExpiryInfo(status.currentVersion, status.buildDate, nowMs)?.expired);
  return (
    reloadNeeded ||
    busy ||
    status.state === "waiting_idle" ||
    (status.state === "auth_required" && status.available && !dismissed) ||
    (status.state === "error" && !dismissed) ||
    Boolean(autoCheck && status.available && !dismissed) ||
    (betaExpired && !dismissed)
  );
}
