import { AlertTriangle, X } from "lucide-react";
import { api, type LibraryProblem, type LibraryTargetInfo } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { libraryProblemKey, type RunLibraryMutation } from "./helpers";

interface OtherSyncErrorsCardProps {
  problems: LibraryProblem[];
  targetById: Map<string, LibraryTargetInfo>;
  busy: boolean;
  bannerRef?: React.RefObject<HTMLElement | null>;
  onDismiss: () => void;
  runMutation: RunLibraryMutation;
}

export function OtherSyncErrorsCard({
  problems,
  targetById,
  busy,
  bannerRef,
  onDismiss,
  runMutation,
}: OtherSyncErrorsCardProps) {
  const { L } = useI18n();
  if (problems.length === 0) return null;

  return (
    <section
      ref={bannerRef}
      className="lib-banner is-warn is-stack lib-conflict-card"
      tabIndex={-1}
    >
      <div className="lib-banner-line lib-banner-head">
        <AlertTriangle size={14} className="lib-warn-icon" />
        <b>
          {L(`有 ${problems.length} 项同步异常`, `${problems.length} sync error(s)`)}
        </b>
        <button
          type="button"
          className="lib-icon-btn"
          aria-label={L("关闭", "Dismiss")}
          onClick={onDismiss}
        >
          <X size={13} />
        </button>
      </div>
      {problems.map((p) => {
        const label = targetById.get(p.scope)?.name ?? p.scope;
        return (
          <div key={libraryProblemKey(p)} className="lib-conflict-error-item">
            <div className="lib-conflict-desc">
              {L(
                `${label} 无法写入 ${p.item || p.kind}`,
                `${label} failed to write ${p.item || p.kind}`,
              )}
            </div>
            <details className="lib-conflict-details">
              <summary>{L("错误详情", "Error details")}</summary>
              <code>{p.error}</code>
            </details>
          </div>
        );
      })}
      <div className="lib-banner-line lib-conflict-actions">
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy}
          onClick={() => void runMutation(() => api.syncLibrary())}
        >
          {L("重试", "Retry")}
        </button>
      </div>
    </section>
  );
}
