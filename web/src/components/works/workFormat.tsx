import { Film, Music } from "lucide-react";
import type { WorkCardRef } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  formatRelativeWorkTime,
  formatWorkSize,
  getWorkKindLabel,
  workDetailCacheKey,
  workTextCacheKey,
} from "../../lib/workFormat";

export {
  formatRelativeWorkTime,
  formatWorkSize,
  getWorkKindLabel,
  workDetailCacheKey,
  workTextCacheKey,
};

export function WorkMediaIcon({ mimeType }: { mimeType?: string }) {
  return mimeType?.startsWith("video/") ? <Film size={20} /> : <Music size={20} />;
}

export function WorkRecovery({
  fallbackRef,
  onReturn,
  onFeedback,
  onRetry,
}: {
  fallbackRef?: WorkCardRef;
  onReturn?: () => void;
  onFeedback?: () => void;
  onRetry: () => void;
}) {
  const { L, resolvedLocale } = useI18n();
  return (
    <>
      {fallbackRef && (
        <p>
          {fallbackRef.title} · {getWorkKindLabel(fallbackRef.kind, resolvedLocale)}
          {fallbackRef.agentName && " · " + fallbackRef.agentName} · v{fallbackRef.version}
        </p>
      )}
      {fallbackRef && (
        <p>
          {L(
            "已锁定发卡时的版本，不会自动打开最新版。",
            "This card is pinned to the original version and won’t open the latest version automatically.",
          )}
        </p>
      )}
      <div className={fallbackRef ? "approval-recovery" : undefined}>
        <button type="button" className="work-act-btn" onClick={onRetry}>
          {L("重试", "Retry")}
        </button>
        {onReturn && (
          <button
            type="button"
            className={onFeedback ? "work-act-btn is-primary" : "work-act-btn"}
            onClick={onFeedback ?? onReturn}
          >
            {onFeedback ? L("返回原卡反馈补稿", "Request a replacement") : L("返回原卡", "Back to card")}
          </button>
        )}
      </div>
    </>
  );
}
