import { X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, type ChangelogResponse } from "../lib/api";
import {
  closeUpdateModal,
  formatUpdateRestartingBanner,
  isPrereleaseVersion,
  refreshAppUpdateIfStale,
  refreshAppUpdateStatus,
  type AppUpdateViewState,
} from "../lib/appUpdate";
import { formatUpdateProgressHeadline } from "../lib/updateProgress";
import {
  defaultChangelogView,
  formatChangelogSummary,
  formatVersionTag,
  groupChangelogByCategory,
  hasStructuredChangelogItems,
  structuredReleasesFromEntries,
  structuredReleasesFromUpdateStatus,
  type ChangelogViewMode,
  type StructuredRelease,
} from "../lib/changelogView";
import { getDesktopPlatform } from "../lib/desktopBridge";
import { useI18n } from "../lib/i18n";
import { UpdateModalBody, UpdateModalFooter } from "./UpdateModalParts";
import "./UpdateModal.css";

function useUpdateHistoryData({
  modalOpen,
  isHistory,
  channel,
  currentVersion,
  latestVersion,
}: {
  modalOpen: boolean;
  isHistory: boolean;
  channel: AppUpdateViewState["channel"];
  currentVersion?: string;
  latestVersion?: string;
}) {
  const [historyData, setHistoryData] = useState<ChangelogResponse | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    if (!modalOpen || !isHistory) return;
    const controller = new AbortController();
    setHistoryLoading(true);
    setHistoryError("");
    void api
      .getChangelog({ limit: 40, channel: channel ?? undefined }, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setHistoryData(res);
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setHistoryError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setHistoryLoading(false);
      });
    return () => controller.abort();
  }, [modalOpen, isHistory, channel, currentVersion, latestVersion, reloadTick]);

  return {
    historyData,
    historyLoading,
    historyError,
    retryHistory: () => setReloadTick((v) => v + 1),
  };
}

function resolveUpdateModalCopy({
  update,
  isHistory,
  currentTag,
  latestTag,
  supportsHotHandover,
  L,
  resolvedLocale,
}: {
  update: AppUpdateViewState;
  isHistory: boolean;
  currentTag: string;
  latestTag: string;
  supportsHotHandover: boolean;
  L: (zh: string, en: string) => string;
  resolvedLocale: ReturnType<typeof useI18n>["resolvedLocale"];
}) {
  const { status, actionError, reloadNeeded } = update;
  const isDesktop = status.runtimeKind === "desktop";
  const title = isHistory
    ? L("更新日志", "Changelog")
    : reloadNeeded
      ? L(`服务已更新至 ${latestTag || "最新版本"}`, `Service updated to ${latestTag || "latest"}`)
      : status.state === "waiting_idle"
        ? latestTag
          ? L(`新版本 ${latestTag} 已就绪`, `${latestTag} is ready`)
          : L("新版本已就绪", "Update ready")
        : status.available && latestTag
          ? L(`更新到 ${latestTag}`, `Update to ${latestTag}`)
          : L("版本与更新", "Version & Updates");

  const subtitle = isHistory
    ? currentTag
      ? L(`当前版本 ${currentTag}`, `Current version ${currentTag}`)
      : ""
    : status.available
      ? currentTag && currentTag !== latestTag
        ? L(`自 ${currentTag} 以来的更新内容`, `Changes since ${currentTag}`)
        : L("新版本更新内容", "What's new in this release")
      : currentTag
        ? L(`当前版本 ${currentTag}`, `Current version ${currentTag}`)
        : "";

  let busyLabel = L("正在更新…", "Updating…");
  let busyBannerText = L("正在准备自动更新…", "Preparing update…");
  const sourceLabel = status.sourceName?.trim() || "GitHub Release";
  const prog = status.state === "restarting" ? null : formatUpdateProgressHeadline(status, resolvedLocale);
  if (prog) {
    busyLabel = prog.pillLabel;
    busyBannerText = prog.title;
  } else if (status.state === "downloading") {
    busyLabel = L("正在下载更新…", "Downloading…");
    busyBannerText = isDesktop
      ? L(
          `正在从 ${sourceLabel} 下载桌面端安装包并校验完整性…`,
          `Downloading desktop package from ${sourceLabel} and verifying integrity…`,
        )
      : L(
          `正在从 ${sourceLabel} 下载更新包并校验完整性…`,
          `Downloading update package from ${sourceLabel} and verifying integrity…`,
        );
  } else if (status.state === "installing") {
    busyLabel = L("正在安装更新…", "Installing…");
    busyBannerText = L("校验通过，正在原子替换程序文件…", "Checksum verified. Replacing binary atomically…");
  } else if (status.state === "restarting") {
    busyLabel = L("正在切换版本…", "Switching version…");
    busyBannerText = formatUpdateRestartingBanner(isDesktop, supportsHotHandover, resolvedLocale);
  }

  const effectiveErr =
    update.checkError || actionError || (status.state === "error" ? status.error : "") || "";
  const confirmLabel = reloadNeeded
    ? L("刷新页面", "Reload page")
    : status.state === "waiting_idle"
      ? L("立即重启", "Restart now")
      : status.state === "auth_required"
        ? L("重新登录并更新", "Sign in & update")
        : effectiveErr && !update.checkError
          ? L("重试更新", "Retry update")
          : L("立即更新", "Update now");

  return { title, subtitle, busyLabel, busyBannerText, effectiveErr, confirmLabel };
}

function buildChangelogSummaryText(
  isHistory: boolean,
  historyData: ChangelogResponse | null,
  releases: StructuredRelease[],
): string {
  if (isHistory && historyData) {
    return formatChangelogSummary({
      totalReleases: historyData.totalReleases,
      displayedReleases: historyData.displayedReleases,
      rangeStart: historyData.rangeStart,
      rangeEnd: historyData.rangeEnd,
    });
  }
  if (releases.length === 0) return "";
  return formatChangelogSummary({
    totalReleases: releases.length,
    displayedReleases: releases.length,
    rangeStart: releases[releases.length - 1]?.version,
    rangeEnd: releases[0]?.version,
  });
}

function useUpdateModalState(update: AppUpdateViewState) {
  const { status, modalOpen, modalMode, channel } = update;
  const isHistory = modalMode === "history";
  const [view, setView] = useState<ChangelogViewMode>(() => defaultChangelogView(modalMode));
  const history = useUpdateHistoryData({
    modalOpen,
    isHistory,
    channel,
    currentVersion: status.currentVersion,
    latestVersion: status.latestVersion,
  });

  useEffect(() => {
    if (modalOpen) setView(defaultChangelogView(modalMode));
  }, [modalOpen, modalMode]);

  useEffect(() => {
    if (!modalOpen || isHistory) return;
    if (status.state === "downloading" || status.state === "installing" || status.state === "restarting") {
      void refreshAppUpdateStatus();
      return;
    }
    if (status.state === "available" && status.available) {
      void refreshAppUpdateIfStale();
    }
    // Only run once per modal open/mode switch so status transitions never trigger redundant fetches or wipe errors.
  }, [modalOpen, isHistory]);

  useEffect(() => {
    if (!modalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeUpdateModal();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [modalOpen]);

  const updateReleases = useMemo(
    () => structuredReleasesFromUpdateStatus(status),
    [
      status.latestVersion,
      status.latestPrerelease,
      status.releaseName,
      status.releaseBody,
      status.publishedAt,
      status.releases,
    ],
  );
  const historyReleases = useMemo(
    () => (history.historyData ? structuredReleasesFromEntries(history.historyData.releases) : []),
    [history.historyData],
  );
  const releases = isHistory ? historyReleases : updateReleases;
  const canToggleViews = useMemo(() => hasStructuredChangelogItems(releases), [releases]);
  const effectiveView: ChangelogViewMode = canToggleViews ? view : "version";
  const groupedByCategory = useMemo(
    () => (canToggleViews ? groupChangelogByCategory(releases) : []),
    [canToggleViews, releases],
  );
  const summaryText = useMemo(
    () => buildChangelogSummaryText(isHistory, history.historyData, releases),
    [isHistory, history.historyData, releases],
  );

  return {
    isHistory,
    setView,
    ...history,
    releases,
    canToggleViews,
    effectiveView,
    groupedByCategory,
    summaryText,
  };
}

export function UpdateModal({ update }: { update: AppUpdateViewState }) {
  const { L, resolvedLocale } = useI18n();
  const { status, modalOpen, checking, reloadNeeded, reloadVersion } = update;
  const isBusy =
    status.state === "downloading" ||
    status.state === "installing" ||
    status.state === "restarting";
  const m = useUpdateModalState(update);

  if (!modalOpen) return null;

  const currentTag = formatVersionTag(m.historyData?.currentVersion || status.currentVersion);
  const latestTag = formatVersionTag(reloadNeeded ? reloadVersion : status.latestVersion);
  const showBetaHeaderBadge =
    !m.isHistory && Boolean(status.latestPrerelease || isPrereleaseVersion(latestTag));
  const isDesktop = status.runtimeKind === "desktop";
  const supportsHotHandover =
    typeof status.supportsHotHandover === "boolean"
      ? status.supportsHotHandover
      : !(isDesktop && getDesktopPlatform() === "windows");

  const copy = resolveUpdateModalCopy({
    update,
    isHistory: m.isHistory,
    currentTag,
    latestTag,
    supportsHotHandover,
    L,
    resolvedLocale,
  });

  return (
    <div className="modal-backdrop update-modal-backdrop" onClick={() => closeUpdateModal()} role="presentation">
      <div
        className="update-modal"
        role="dialog"
        aria-modal="true"
        aria-label={copy.title}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="update-modal__head">
          <div className="update-modal__title-wrap">
            <h2>{copy.title}</h2>
            {showBetaHeaderBadge && <span className="update-release-badge">Beta</span>}
            {copy.subtitle && <span className="update-modal__subtitle">{copy.subtitle}</span>}
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label={m.isHistory ? L("关闭更新日志", "Close changelog") : L("关闭更新弹窗", "Close update dialog")}
            onClick={() => closeUpdateModal()}
          >
            <X size={16} />
          </button>
        </header>

        <UpdateModalBody
          isHistory={m.isHistory}
          status={status}
          checking={checking}
          isBusy={isBusy}
          busyBannerText={copy.busyBannerText}
          effectiveErr={copy.effectiveErr}
          reloadNeeded={reloadNeeded}
          latestTag={latestTag}
          currentTag={currentTag}
          supportsHotHandover={supportsHotHandover}
          historyLoading={m.historyLoading}
          historyError={m.historyError}
          retryHistory={m.retryHistory}
          releases={m.releases}
          groupedByCategory={m.groupedByCategory}
          summaryText={m.summaryText}
          canToggleViews={m.canToggleViews}
          effectiveView={m.effectiveView}
          onSelectView={m.setView}
        />

        <UpdateModalFooter
          isHistory={m.isHistory}
          status={status}
          latestTag={latestTag}
          checking={checking}
          isBusy={isBusy}
          reloadNeeded={reloadNeeded}
          busyLabel={copy.busyLabel}
          confirmLabel={copy.confirmLabel}
        />
      </div>
    </div>
  );
}
