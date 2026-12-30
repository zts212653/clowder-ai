import { WorkingIndicator, RefreshSpinner } from "../ui/WorkingIndicator";
import { ExternalLink, Github, LogIn, Send } from "lucide-react";
import { useI18n } from "../lib/i18n";
import { openExternalLink } from "../lib/openRouter";
import type { ResolvedFeedbackChannel } from "../lib/feedback.ts";

export type FeedbackBusy = "" | "submit" | "auth" | "fallback" | "analysis" | "adopt";

export interface FeedbackSubmitControlsProps {
  busy: FeedbackBusy;
  statusLoading: boolean;
  directReady: boolean;
  canDesktopBrowserAuth: boolean;
  draftComplete: boolean;
  channel: ResolvedFeedbackChannel;
  statusHint: string;
  statusAction: { label: string; run: () => void } | null;
  notice: string;
  hasLinkedTopic: boolean;
  onPrimaryAction: () => void;
  onSubmitBrowser: () => void;
  onRefresh: () => void;
}

interface PrimaryButtonTextOptions {
  busy: FeedbackBusy;
  statusLoading: boolean;
  directReady: boolean;
  canDesktopBrowserAuth: boolean;
  draftComplete: boolean;
  channel: ResolvedFeedbackChannel;
  L: ReturnType<typeof useI18n>["L"];
}

function primaryButtonText({
  busy,
  statusLoading,
  directReady,
  canDesktopBrowserAuth,
  draftComplete,
  channel,
  L,
}: PrimaryButtonTextOptions): string {
  if (busy === "submit") return L(`正在提交到 ${channel.provider}…`, `Submitting to ${channel.provider}…`);
  if (busy === "auth") return L(`正在打开 ${channel.provider} 登录窗口…`, `Opening ${channel.provider} sign-in…`);
  if (busy === "fallback") return L("正在打开并复制…", "Opening and copying…");
  if (statusLoading) return L("检测中…", "Checking…");
  if (directReady) return L(`一键提交到 ${channel.provider}`, `Submit to ${channel.provider}`);
  if (canDesktopBrowserAuth) {
    if (draftComplete) {
      return channel.authExpired
        ? L(`重新登录并提交到 ${channel.provider}`, `Sign in again & submit to ${channel.provider}`)
        : L(`登录并提交到 ${channel.provider}`, `Sign in & submit to ${channel.provider}`);
    }
    return channel.authExpired
      ? L(`重新登录 ${channel.provider}`, `Sign in again to ${channel.provider}`)
      : channel.authLabel;
  }
  return L("打开浏览器并复制正文", "Open in browser & copy body");
}

export function FeedbackSubmitControls({
  busy,
  statusLoading,
  directReady,
  canDesktopBrowserAuth,
  draftComplete,
  channel,
  statusHint,
  statusAction,
  notice,
  hasLinkedTopic,
  onPrimaryAction,
  onSubmitBrowser,
  onRefresh,
}: FeedbackSubmitControlsProps) {
  const { L } = useI18n();
  const showAuthBanner = !statusLoading && !directReady && canDesktopBrowserAuth;
  const isSpinning = busy === "submit" || busy === "auth" || busy === "fallback" || statusLoading;
  return (
    <>
      {showAuthBanner && (
        <div className={`feedback-auth-guide${channel.authExpired ? " is-expired" : ""}`} role="status">
          <LogIn size={14} aria-hidden="true" />
          <span>
            {channel.authExpired
              ? channel.authMessage ||
                L(
                  `${channel.provider} 登录状态已过期，请重新登录后直接提交反馈。`,
                  `Your ${channel.provider} session expired. Sign in again to submit directly.`,
                )
              : L(
                  `登录 ${channel.provider} 后即可直接在猫咖内提交反馈，无需安装命令行工具。`,
                  `Sign in to ${channel.provider} to submit feedback directly without installing a CLI.`,
                )}
          </span>
        </div>
      )}

      <div className="feedback-submit-row">
        <button
          type="button"
          className="btn primary feedback-primary-btn"
          disabled={Boolean(busy) || statusLoading}
          aria-busy={isSpinning}
          onClick={onPrimaryAction}
        >
          {isSpinning ? (
            <WorkingIndicator tone="inherit" size={14} />
          ) : directReady ? (
            channel.isGitHub ? (
              <Github size={14} aria-hidden="true" />
            ) : (
              <Send size={14} aria-hidden="true" />
            )
          ) : canDesktopBrowserAuth ? (
            <LogIn size={14} aria-hidden="true" />
          ) : (
            <ExternalLink size={14} aria-hidden="true" />
          )}
          <span>
            {primaryButtonText({ busy, statusLoading, directReady, canDesktopBrowserAuth, draftComplete, channel, L })}
          </span>
        </button>
        <button
          type="button"
          className="feedback-link-btn feedback-refresh-btn"
          disabled={statusLoading || Boolean(busy)}
          onClick={onRefresh}
        >
          <RefreshSpinner active={statusLoading} size={11} />
          <span>{L("重新检测", "Re-check")}</span>
        </button>
      </div>

      {notice && !hasLinkedTopic && (
        <div className="feedback-notice" role="status">{notice}</div>
      )}

      {(statusHint || statusAction || showAuthBanner) && (
        <div className="feedback-hint">
          {statusHint && <span>{statusHint}</span>}
          <div className="feedback-hint-actions">
            {showAuthBanner && (
              <button
                type="button"
                className="feedback-link-btn"
                disabled={Boolean(busy)}
                onClick={onSubmitBrowser}
              >
                {L("改用浏览器打开并复制正文", "Open in browser & copy body")}
              </button>
            )}
            {statusAction && (
              <button type="button" className="feedback-link-btn" onClick={statusAction.run}>
                {statusAction.label}
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}

export interface FeedbackStatusMetaOptions {
  channel: ResolvedFeedbackChannel;
  statusLoading: boolean;
  statusError: string;
  directReady: boolean;
  canDesktopBrowserAuth: boolean;
  copiedCmd: string;
  copyCommand: (cmd: string) => Promise<void>;
  L: ReturnType<typeof useI18n>["L"];
}

export function resolveFeedbackStatusMeta({
  channel,
  statusLoading,
  statusError,
  directReady,
  canDesktopBrowserAuth,
  copiedCmd,
  copyCommand,
  L,
}: FeedbackStatusMetaOptions) {
  const cliLabel = channel.cliName || `${channel.provider} CLI`;
  let statusHint = "";
  if (!statusLoading) {
    if (statusError) {
      statusHint = L(
        `反馈通道状态检测失败，可先在浏览器中打开 ${channel.provider} 新建页面并复制正文`,
        `Could not check feedback channel — you can still open ${channel.provider} in your browser and copy the body`,
      );
    } else if (directReady) {
      const target = channel.repo ? `${channel.provider} · ${channel.repo}` : channel.provider;
      statusHint =
        channel.authMethod === "browser"
          ? L(`已登录 · 目标仓库：${target}`, `Signed in · Target repo: ${target}`)
          : channel.repo
            ? L(`目标仓库：${target}`, `Target repo: ${target}`)
            : "";
    } else if (canDesktopBrowserAuth) {
      statusHint = channel.repo
        ? L(`目标仓库：${channel.provider} · ${channel.repo}`, `Target repo: ${channel.provider} · ${channel.repo}`)
        : "";
    } else if (channel.canBrowserAuth) {
      statusHint = L(
        `未登录 ${channel.provider}；在猫咖桌面端中可直接内置登录提交，当前将打开浏览器新建页面并复制正文`,
        `Not signed in to ${channel.provider}. Built-in sign-in is available in the desktop app; here it will open your browser and copy the body.`,
      );
    } else if (!channel.cliInstalled) {
      statusHint = L(
        `未安装 ${cliLabel}，将打开浏览器新建 ${channel.provider} Issue 并复制正文`,
        `${cliLabel} not installed — will open ${channel.provider} in your browser and copy the body`,
      );
    } else {
      statusHint = L(
        `${cliLabel} 未登录，将打开浏览器新建 ${channel.provider} Issue 并复制正文`,
        `${cliLabel} not signed in — will open ${channel.provider} in your browser and copy the body`,
      );
    }
  }

  let statusAction: { label: string; run: () => void } | null = null;
  if (!statusLoading && !statusError && !directReady && !canDesktopBrowserAuth) {
    if (!channel.cliInstalled) {
      if (channel.cliInstallUrl) {
        statusAction = {
          label: L(`安装 ${cliLabel}`, `Install ${cliLabel}`),
          run: () => void openExternalLink(channel.cliInstallUrl).catch(() => false),
        };
      } else if (channel.cliInstallHint) {
        const hintCmd = channel.cliInstallHint;
        statusAction = {
          label:
            copiedCmd === hintCmd
              ? L("已复制安装命令", "Copied install command")
              : L(`复制安装命令`, `Copy install command`),
          run: () => void copyCommand(hintCmd),
        };
      }
    } else if (!channel.cliLoggedIn && channel.cliLoginCmd) {
      const loginCmd = channel.cliLoginCmd;
      statusAction = {
        label:
          copiedCmd === loginCmd
            ? L(`已复制 ${loginCmd}`, `Copied \`${loginCmd}\``)
            : L(`复制 ${loginCmd}`, `Copy \`${loginCmd}\``),
        run: () => void copyCommand(loginCmd),
      };
    }
  }

  return { statusHint, statusAction };
}
