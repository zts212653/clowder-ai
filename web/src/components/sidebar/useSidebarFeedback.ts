import { useCallback, type RefObject } from "react";
import type { Topic } from "../../lib/api";
import { toast } from "../../lib/toast";

export function useSidebarFeedback({
  onTogglePin,
  onReorderTopics,
  listRef,
  pinnedSectionRef,
  L,
}: {
  onTogglePin: (t: Topic) => void | Promise<void>;
  onReorderTopics?: (orderedMainIds: string[]) => void | Promise<boolean | void>;
  listRef: RefObject<HTMLDivElement | null>;
  pinnedSectionRef: RefObject<HTMLDivElement | null>;
  L: (zh: string, en: string) => string;
}) {
  const showCtxToast = useCallback(
    (text: string, isError = false, action?: { label: string; onClick: () => void }) => {
      const opts = {
        action,
        durationMs: action ? 5200 : isError ? 5500 : 2400,
      };
      if (isError) toast.error(text, opts);
      else toast.success(text, opts);
    },
    [],
  );

  const handleTogglePinSafe = useCallback(
    (topic: Topic) => {
      void Promise.resolve()
        .then(() => onTogglePin(topic))
        .catch(() => {
          showCtxToast(L("置顶操作失败，请重试", "Failed to update pin. Retry."), true);
        });
    },
    [onTogglePin, showCtxToast, L],
  );

  const handleReorderSafe = useCallback(
    (orderedMainIds: string[]) => {
      if (!onReorderTopics) return;
      void Promise.resolve()
        .then(() => onReorderTopics(orderedMainIds))
        .then((ok) => {
          if (ok === false) {
            showCtxToast(L("排序保存失败，已回滚", "Failed to save order. Reverted."), true);
          }
        })
        .catch(() => {
          showCtxToast(L("排序保存失败，已回滚", "Failed to save order. Reverted."), true);
        });
    },
    [onReorderTopics, showCtxToast, L],
  );

  const scrollToPinnedTopic = useCallback(
    (targetTopicId?: string) => {
      const container = listRef.current;
      if (targetTopicId && container) {
        const escaped =
          typeof CSS !== "undefined" && typeof CSS.escape === "function"
            ? CSS.escape(targetTopicId)
            : targetTopicId.replace(/"/g, '\\"');
        const targetEl = container.querySelector<HTMLElement>(
          `.sb-pinned-section [data-topic-id="${escaped}"]`,
        );
        if (targetEl && typeof targetEl.scrollIntoView === "function") {
          targetEl.scrollIntoView({ block: "nearest", behavior: "auto" });
          return;
        }
      }
      const el = pinnedSectionRef.current;
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "start", behavior: "auto" });
      }
    },
    [listRef, pinnedSectionRef],
  );

  return {
    showCtxToast,
    handleTogglePinSafe,
    handleReorderSafe,
    scrollToPinnedTopic,
  };
}
