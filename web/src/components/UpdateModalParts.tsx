import { AlertCircle, CheckCircle2, ExternalLink, Info } from "lucide-react";
import { Fragment } from "react";
import { useThemePackages } from "../lib/appearance";
import {
  applyAppUpdate,
  BETA_EXPIRY_DAYS,
  checkForAppUpdate,
  closeUpdateModal,
  dismissUpdateNotice,
  formatUpdateAvailableEmptyHint,
  formatUpdateWaitingIdleBanner,
  getBetaExpiryInfo,
  openUpdateModal,
  openUpdateReleasePage,
  type AppUpdateViewState,
} from "../lib/appUpdate";
import {
  CATEGORY_LABELS,
  splitInlineCode,
  type ChangelogViewMode,
  type StructuredRelease,
  type groupChangelogByCategory,
} from "../lib/changelogView";
import type { ChangelogCategory } from "../lib/desktopBridge";
import { useI18n } from "../lib/i18n";
import { formatUpdateProgressHeadline } from "../lib/updateProgress";
import { MarkdownContent } from "./markdown/MarkdownContent";
import { RefreshSpinner, WorkingIndicator } from "../ui/WorkingIndicator";

const CATEGORY_BADGE_CLASS: Record<ChangelogCategory, string> = {
  feature: "changelog-badge--feature",
  improvement: "changelog-badge--improvement",
  fix: "changelog-badge--fix",
};

function ChangelogItemText({ text }: { text: string }) {
  const parts = splitInlineCode(text);
  return (
    <span className="changelog-list__text">
      {parts.map((part, idx) =>
        part.code ? (
          <code key={idx} className="changelog-inline-code">
            {part.text}
          </code>
        ) : (
          <Fragment key={idx}>{part.text}</Fragment>
        ),
      )}
    </span>
  );
}

export function UpdateStatusBanners({
  status,
  checking,
  isBusy,
  busyBannerText,
  effectiveErr,
  reloadNeeded,
  latestTag,
  currentTag,
  supportsHotHandover,
}: {
  status: AppUpdateViewState["status"];
  checking: boolean;
  isBusy: boolean;
  busyBannerText: string;
  effectiveErr: string;
  reloadNeeded: boolean;
  latestTag: string;
  currentTag: string;
  supportsHotHandover: boolean;
}) {
  const { L, resolvedLocale } = useI18n();
  const prog = isBusy && status.state !== "restarting" ? formatUpdateProgressHeadline(status, resolvedLocale) : null;
  const betaExpiry = getBetaExpiryInfo(status.currentVersion, status.buildDate);
  const themes = useThemePackages();
  return (
    <>
      {themes.length > 0 && status.available && !checking && !isBusy && !reloadNeeded && status.state !== "waiting_idle" && (
        <div className="update-banner is-warn" role="status">
          <Info size={15} aria-hidden="true" />
          <span>{L(
            `已启用 ${themes.map(p => p.name).join("、")}。更新可能覆盖本机主题入口，请先确认新版支持主题包。`,
            `Enabled themes: ${themes.map(p => p.name).join(", ")}. Updating may replace local theme support. Check that the new version supports theme packages.`,
          )}</span>
        </div>
      )}
      {checking && (
        <div className="update-banner" role="status">
          <WorkingIndicator tone="inherit" size={15} />
          <span>{L("正在检查最新版本与更新日志…", "Checking for latest release and changelog…")}</span>
        </div>
      )}
      {isBusy && prog ? (
        <div className={`update-banner is-progress${prog.tone === "warn" ? " is-warn" : ""}`} role="status">
          <div className="update-banner__top">
            <div className="update-banner__lead">
              {prog.stalled ? (
                <AlertCircle size={15} aria-hidden="true" />
              ) : (
                <WorkingIndicator tone="inherit" size={15} />
              )}
              <span>{prog.title}</span>
              {status.runtimeKind === "server" && (
                <span className="update-banner__pkg-step">
                  {status.progress?.target === "desktop" ? L("桌面端", "Desktop") : "CLI"}
                </span>
              )}
            </div>
            {prog.pct !== null && (
              <span className="update-banner__pct tnum">{prog.pct}%</span>
            )}
          </div>
          {prog.pct !== null && (
            <div
              className="update-progress-track"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={prog.pct}
            >
              <div className="update-progress-fill" style={{ width: `${prog.pct}%` }} />
            </div>
          )}
          {prog.stats && (
            <div className="update-banner__meta tnum">{prog.stats}</div>
          )}
        </div>
      ) : isBusy ? (
        <div className="update-banner" role="status">
          <WorkingIndicator tone="inherit" size={15} />
          <span>{busyBannerText}</span>
        </div>
      ) : null}
      {status.state === "waiting_idle" && (
        <div className="update-banner is-warn" role="status">
          <Info size={15} />
          <span>
            {formatUpdateWaitingIdleBanner(
              latestTag,
              status.workingTopics,
              supportsHotHandover,
              resolvedLocale,
            )}
          </span>
        </div>
      )}
      {status.state === "auth_required" && !checking && !isBusy && (
        <div className={`update-banner ${status.available ? "is-warn" : "is-muted"}`} role="status">
          {status.available ? <AlertCircle size={15} /> : <Info size={15} />}
          <span>
            {status.authHint ||
              (status.available
                ? L(
                    "当前更新源登录态已过期，点击下方「重新登录并更新」在内置浏览器完成登录后继续下载。",
                    "Your update source session has expired. Click Sign in & update below to sign in and resume downloading.",
                  )
                : L(
                    "当前更新源需要登录后访问，点击下方按钮在内置浏览器完成登录。",
                    "Sign in is required to access this update source. Click below to sign in.",
                  ))}
          </span>
        </div>
      )}
      {effectiveErr && (
        <div className="update-banner is-error" role="alert">
          <AlertCircle size={15} />
          <span>{effectiveErr}</span>
        </div>
      )}
      {status.available && !status.canSelfUpdate && status.unsupportedReason && !isBusy && (
        <div className="update-banner is-muted">
          <Info size={15} />
          <span>{status.unsupportedReason}</span>
        </div>
      )}
      {!status.available && !checking && !isBusy && !reloadNeeded && betaExpiry?.expired && (
        <div className="update-banner is-warn" role="status">
          <AlertCircle size={15} />
          <span>
            {L(
              `当前 Beta 测试版已构建 ${betaExpiry.ageDays} 天（超过 ${BETA_EXPIRY_DAYS} 天保质期），建议检查更新升级到最新版，或在设置中切回正式版频道。`,
              `This beta build is ${betaExpiry.ageDays} days old (past the ${BETA_EXPIRY_DAYS}-day window). Check for updates to upgrade or switch back to the Stable channel in Settings.`,
            )}
          </span>
        </div>
      )}
      {!status.available && !checking && !reloadNeeded && status.state === "up_to_date" && (
        <div className="update-banner is-muted" role="status">
          <CheckCircle2 size={15} />
          <span>
            {L(
              `当前已是最新版本 ${latestTag || currentTag}。`,
              `You're up to date (${latestTag || currentTag}).`,
            )}
          </span>
        </div>
      )}
    </>
  );
}

function UpdateChangelogCategoryGroups({
  groupedByCategory,
}: {
  groupedByCategory: ReturnType<typeof groupChangelogByCategory>;
}) {
  return (
    <div className="changelog-groups">
      {groupedByCategory.map((group) => (
        <section key={group.key} className="changelog-group" aria-label={group.label}>
          <h3 className="changelog-group__title">
            <span>{group.label}</span>
            <span className="changelog-group__count">{group.items.length}</span>
          </h3>
          <ul className="changelog-list">
            {group.items.map((item, idx) => (
              <li key={`${group.key}-${item.version}-${idx}`} className="changelog-list__item">
                <ChangelogItemText text={item.text} />
                <span className="changelog-list__ver">{item.tag}</span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function UpdateChangelogVersionGroups({ releases }: { releases: StructuredRelease[] }) {
  const { L } = useI18n();
  return (
    <div className="changelog-groups">
      {releases.map((rel) => {
        const showName =
          rel.name && rel.name.trim() !== rel.tag && rel.name.trim() !== `Clowder AI ${rel.tag}`;
        return (
          <section key={rel.tag} className="changelog-group" aria-label={rel.tag}>
            <h3 className="changelog-group__title">
              <span className="changelog-group__ver">{rel.tag}</span>
              {rel.prerelease && <span className="update-release-badge">Beta</span>}
              {showName && <span className="update-release-name">{rel.name}</span>}
              {rel.date && <span className="changelog-group__date">{rel.date}</span>}
            </h3>
            {rel.items.length > 0 ? (
              <ul className="changelog-list">
                {rel.items.map((item, idx) => (
                  <li
                    key={`${rel.tag}-${idx}`}
                    className="changelog-list__item changelog-list__item--tagged"
                  >
                    <span className={`changelog-badge ${CATEGORY_BADGE_CLASS[item.category]}`}>
                      {CATEGORY_LABELS[item.category]}
                    </span>
                    <ChangelogItemText text={item.text} />
                  </li>
                ))}
              </ul>
            ) : rel.body ? (
              <div className="update-release-body">
                <MarkdownContent content={rel.body} compact />
              </div>
            ) : (
              <p className="update-empty" style={{ margin: 0 }}>
                {L("该版本未附带详细更新说明。", "No release notes provided for this version.")}
              </p>
            )}
          </section>
        );
      })}
    </div>
  );
}

export function UpdateChangelogReleases({
  releases,
  groupedByCategory,
  summaryText,
  canToggleViews,
  effectiveView,
  onSelectView,
}: {
  releases: StructuredRelease[];
  groupedByCategory: ReturnType<typeof groupChangelogByCategory>;
  summaryText: string;
  canToggleViews: boolean;
  effectiveView: ChangelogViewMode;
  onSelectView: (next: ChangelogViewMode) => void;
}) {
  const { L } = useI18n();
  return (
    <>
      {(summaryText || canToggleViews) && (
        <div className="update-modal__meta">
          <span className="update-modal__summary">{summaryText}</span>
          {canToggleViews && (
            <div className="seg seg-sm" role="radiogroup" aria-label={L("更新日志视图", "Changelog view")}>
              <button
                type="button"
                role="radio"
                aria-checked={effectiveView === "category"}
                className={`seg-btn${effectiveView === "category" ? " is-active" : ""}`}
                onClick={() => onSelectView("category")}
              >
                {L("按类别", "By category")}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={effectiveView === "version"}
                className={`seg-btn${effectiveView === "version" ? " is-active" : ""}`}
                onClick={() => onSelectView("version")}
              >
                {L("按版本", "By version")}
              </button>
            </div>
          )}
        </div>
      )}
      {effectiveView === "category" ? (
        <UpdateChangelogCategoryGroups groupedByCategory={groupedByCategory} />
      ) : (
        <UpdateChangelogVersionGroups releases={releases} />
      )}
    </>
  );
}

export interface UpdateModalBodyProps {
  isHistory: boolean;
  status: AppUpdateViewState["status"];
  checking: boolean;
  isBusy: boolean;
  busyBannerText: string;
  effectiveErr: string;
  reloadNeeded: boolean;
  latestTag: string;
  currentTag: string;
  supportsHotHandover: boolean;
  historyLoading: boolean;
  historyError: string;
  retryHistory: () => void;
  releases: StructuredRelease[];
  groupedByCategory: ReturnType<typeof groupChangelogByCategory>;
  summaryText: string;
  canToggleViews: boolean;
  effectiveView: ChangelogViewMode;
  onSelectView: (next: ChangelogViewMode) => void;
}

export function UpdateModalBody(props: UpdateModalBodyProps) {
  const { isHistory, status, checking, reloadNeeded, supportsHotHandover, releases } = props;
  const { L, resolvedLocale } = useI18n();
  return (
    <div className="update-modal__body">
      {!isHistory && (
        <UpdateStatusBanners
          status={status}
          checking={checking}
          isBusy={props.isBusy}
          busyBannerText={props.busyBannerText}
          effectiveErr={props.effectiveErr}
          reloadNeeded={reloadNeeded}
          latestTag={props.latestTag}
          currentTag={props.currentTag}
          supportsHotHandover={supportsHotHandover}
        />
      )}

      {isHistory && props.historyLoading ? (
        <div className="update-modal__status" role="status">
          <WorkingIndicator tone="inherit" size={15} />
          <span>{L("正在读取更新日志…", "Loading changelog…")}</span>
        </div>
      ) : isHistory && props.historyError ? (
        <div className="update-banner is-error" role="alert">
          <AlertCircle size={15} />
          <span>{props.historyError}</span>
          <button type="button" className="btn btn-sm update-modal__retry" onClick={props.retryHistory}>
            {L("重试", "Retry")}
          </button>
        </div>
      ) : releases.length > 0 ? (
        <UpdateChangelogReleases
          releases={releases}
          groupedByCategory={props.groupedByCategory}
          summaryText={props.summaryText}
          canToggleViews={props.canToggleViews}
          effectiveView={props.effectiveView}
          onSelectView={props.onSelectView}
        />
      ) : isHistory ? (
        <p className="update-empty">{L("暂无可显示的更新记录。", "No changelog entries available.")}</p>
      ) : !checking ? (
        reloadNeeded ? (
          <p className="update-empty">
            {L(
              "服务端已切换到新版本，刷新页面即可加载最新前端资源。",
              "The service is running the new version. Reload the page to load the latest UI.",
            )}
          </p>
        ) : status.state === "waiting_idle" || props.isBusy ? null : (
          <p className="update-empty">
            {status.available
              ? formatUpdateAvailableEmptyHint(supportsHotHandover, resolvedLocale)
              : L(
                  "点击下方「检查更新」可拉取最新 Release 与更新日志。",
                  "Click Check for updates below to fetch the latest release and changelog.",
                )}
          </p>
        )
      ) : null}
    </div>
  );
}

function UpdateAvailableFooterActions({
  status,
  checking,
  isBusy,
  reloadNeeded,
  busyLabel,
  confirmLabel,
}: {
  status: AppUpdateViewState["status"];
  checking: boolean;
  isBusy: boolean;
  reloadNeeded: boolean;
  busyLabel: string;
  confirmLabel: string;
}) {
  const { L } = useI18n();
  return (
    <>
      {!reloadNeeded && status.state !== "waiting_idle" && status.state !== "restarting" && (
        <button
          type="button"
          className="btn"
          disabled={isBusy || checking}
          onClick={() => void checkForAppUpdate()}
        >
          <RefreshSpinner active={checking} size={13} />
          <span>{checking ? L("检查中…", "Checking…") : L("重新检查", "Recheck")}</span>
        </button>
      )}
      {isBusy ? (
        <button type="button" className="btn" onClick={() => closeUpdateModal()}>
          {L("后台继续", "Continue in background")}
        </button>
      ) : (
        <button type="button" className="btn" onClick={() => dismissUpdateNotice()}>
          {L("稍后", "Later")}
        </button>
      )}
      {reloadNeeded || isBusy || status.canSelfUpdate || status.state === "waiting_idle" ? (
        <button
          type="button"
          className="btn primary"
          disabled={isBusy || (!reloadNeeded && checking)}
          onClick={() => void applyAppUpdate()}
        >
          {isBusy ? (
            <>
              <WorkingIndicator tone="inherit" size={13} />
              <span className="tnum">{busyLabel}</span>
            </>
          ) : (
            <span>{confirmLabel}</span>
          )}
        </button>
      ) : (
        <button type="button" className="btn primary" onClick={() => void openUpdateReleasePage()}>
          <span>{L("前往发布页", "Open release page")}</span>
          <ExternalLink size={13} />
        </button>
      )}
    </>
  );
}

export interface UpdateModalFooterProps {
  isHistory: boolean;
  status: AppUpdateViewState["status"];
  latestTag: string;
  checking: boolean;
  isBusy: boolean;
  reloadNeeded: boolean;
  busyLabel: string;
  confirmLabel: string;
}

export function UpdateModalFooter({
  isHistory,
  status,
  latestTag,
  checking,
  isBusy,
  reloadNeeded,
  busyLabel,
  confirmLabel,
}: UpdateModalFooterProps) {
  const { L } = useI18n();
  const isWaitingIdle = status.state === "waiting_idle";
  return (
    <footer className="update-modal__foot">
      {!isHistory && status.releaseUrl ? (
        <button type="button" className="btn ghost btn-sm" onClick={() => void openUpdateReleasePage()}>
          <span>
            {status.sourceName?.trim()
              ? L(`在 ${status.sourceName.trim()} 查看`, `View on ${status.sourceName.trim()}`)
              : L("在 GitHub 查看", "View on GitHub")}
          </span>
          <ExternalLink size={12} />
        </button>
      ) : (
        <span />
      )}

      <div className="update-modal__foot-actions">
        {isHistory ? (
          <>
            {isWaitingIdle ? (
              <button type="button" className="btn primary" onClick={() => openUpdateModal()}>
                <span>
                  {latestTag
                    ? L(`重启至 ${latestTag}`, `Restart to ${latestTag}`)
                    : L("立即重启", "Restart now")}
                </span>
              </button>
            ) : status.available && latestTag ? (
              <button type="button" className="btn primary" onClick={() => openUpdateModal()}>
                <span>{L(`查看新版本 ${latestTag}`, `View ${latestTag}`)}</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn"
                disabled={checking}
                onClick={() => void checkForAppUpdate({ openModalOnAvailable: true })}
              >
                <RefreshSpinner active={checking} size={13} />
                <span>{checking ? L("检查中…", "Checking…") : L("检查更新", "Check for updates")}</span>
              </button>
            )}
            <button
              type="button"
              className={status.available || isWaitingIdle ? "btn" : "btn primary"}
              onClick={() => closeUpdateModal()}
            >
              {L("关闭", "Close")}
            </button>
          </>
        ) : status.available || reloadNeeded || isBusy || isWaitingIdle ? (
          <UpdateAvailableFooterActions
            status={status}
            checking={checking}
            isBusy={isBusy}
            reloadNeeded={reloadNeeded}
            busyLabel={busyLabel}
            confirmLabel={confirmLabel}
          />
        ) : (
          <>
            <button
              type="button"
              className={status.state === "auth_required" ? "btn primary" : "btn"}
              disabled={checking}
              onClick={() => void checkForAppUpdate()}
            >
              <RefreshSpinner active={checking} size={13} />
              <span>
                {checking
                  ? L("检查中…", "Checking…")
                  : status.state === "auth_required"
                    ? status.authLabel || L("登录检查更新", "Sign in to check")
                    : L("检查更新", "Check for updates")}
              </span>
            </button>
            <button
              type="button"
              className={status.state === "auth_required" ? "btn" : "btn primary"}
              onClick={() => closeUpdateModal()}
            >
              {L("关闭", "Close")}
            </button>
          </>
        )}
      </div>
    </footer>
  );
}
