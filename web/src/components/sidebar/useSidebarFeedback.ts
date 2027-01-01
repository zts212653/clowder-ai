import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, type MutableRefObject, type RefObject } from "react";
import type { Topic } from "../../lib/api";
import { tr } from "../../lib/i18n";
import { toast } from "../../lib/toast";
import { shouldAutoRevealSelection, type LocateSidebarTopic, type SidebarSelectionKey } from "../../lib/sidebarView";
import type { useSidebarState } from "./useSidebarState";

function reportMissingTopic() {
  toast.info(tr("侧栏中未找到当前话题", "Current topic not found in sidebar"), { placement: "below-topbar" });
}

function escapeTopicId(id: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(id)
    : id.replace(/"/g, '\\"');
}

function captureUnpinFocusNeighbor(container: HTMLElement | null, topicId: string): string | null {
  if (!container) return null;
  const active = document.activeElement as HTMLElement | null;
  const row = container.querySelector<HTMLElement>(
    `.topic-row[data-topic-id="${escapeTopicId(topicId)}"]`,
  );
  if (!active || !row || (!row.contains(active) && !active.closest(".topic-ctx-menu"))) return null;
  const rows = Array.from(container.querySelectorAll<HTMLElement>(".topic-row[data-topic-id]"));
  const idx = rows.indexOf(row);
  if (idx < 0) return null;
  return (rows[idx + 1] ?? rows[idx - 1])?.getAttribute("data-topic-id") ?? "";
}

export function useSidebarNavigation(
  state: ReturnType<typeof useSidebarState>,
  listRef: RefObject<HTMLDivElement | null>,
  locateTopicRef: MutableRefObject<LocateSidebarTopic | null> | undefined,
  allowSelection: boolean,
  hidden: boolean,
) {
  const lastSelection = useRef<SidebarSelectionKey | null>(null);
  const { selectedTopicId, useProjectGroups, locate, target, setLocate } = state;
  const selectedId = allowSelection ? selectedTopicId : null;
  const hasTarget = Boolean(target);
  const highlight = useRef<HTMLElement | null>(null);
  const timer = useRef(0);
  const clearHighlight = useCallback(() => {
    window.clearTimeout(timer.current);
    highlight.current?.classList.remove("is-located");
    highlight.current = null;
  }, []);
  useEffect(() => clearHighlight, [clearHighlight]);

  useImperativeHandle(locateTopicRef, () => state.requestLocateTopic, [state.requestLocateTopic]);

  // Scroll on navigation or explicit reveal only. A hidden list must wait until it is visible.
  useLayoutEffect(() => {
    if (hidden) return;
    const next = { selectedId, useProjectGroups };
    const auto = shouldAutoRevealSelection(lastSelection.current, next);
    if (lastSelection.current?.selectedId !== selectedId) clearHighlight();
    if (locate?.exact && locate.id !== selectedId) {
      setLocate(null);
      return;
    }
    if (!target) {
      if (!selectedId) lastSelection.current = null;
      if (locate) setLocate(null);
      if (locate?.exact) reportMissingTopic();
      return;
    }
    lastSelection.current = next;
    if (!locate && !auto) return;
    const section = state.revealTopic(target, Boolean(locate));
    const frame = window.requestAnimationFrame(() => {
      const scope = section ? ".sb-" + section + "-section " : "";
      const selector = scope + '.topic-row[data-topic-id="' + escapeTopicId(target.id) + '"]';
      const list = listRef.current;
      const row = list?.querySelector<HTMLElement>(selector);
      if (locate) setLocate(null);
      if (!list || !row) {
        if (locate?.exact) reportMissingTopic();
        return;
      }
      if (locate?.exact) {
        const bounds = list.getBoundingClientRect();
        const rect = row.getBoundingClientRect();
        if (rect.top < bounds.top || rect.bottom > bounds.bottom) {
          list.scrollTop += rect.top - bounds.top - (list.clientHeight - rect.height) / 2;
        }
      } else {
        row.scrollIntoView({ block: "nearest" });
      }
      if (!locate) return;
      clearHighlight();
      highlight.current = row;
      row.classList.add("is-located");
      timer.current = window.setTimeout(clearHighlight, 1500);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [selectedId, useProjectGroups, locate, hasTarget, clearHighlight, setLocate, hidden]);
}

export function useSidebarFeedback({
  expandSection,
  onTogglePin,
  onReorderTopics,
  listRef,
  pinnedSectionRef,
  L,
}: {
  expandSection: (section: "pinned") => void;
  onTogglePin: (t: Topic) => void | Promise<void>;
  onReorderTopics?: (orderedMainIds: string[]) => void | Promise<boolean | void>;
  listRef: RefObject<HTMLDivElement | null>;
  pinnedSectionRef: RefObject<HTMLDivElement | null>;
  L: (zh: string, en: string) => string;
}) {
  const pinnedFrame = useRef(0);
  useEffect(() => () => window.cancelAnimationFrame(pinnedFrame.current), []);
  const focusRafRef = useRef<number>(0);

  useEffect(() => () => window.cancelAnimationFrame(focusRafRef.current), []);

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

  const handleTogglePinSafe = useCallback(async (topic: Topic) => {
    const neighbor = topic.pinned ? captureUnpinFocusNeighbor(listRef.current, topic.id) : null;
    await onTogglePin(topic);
    if (neighbor === null || !listRef.current) return;
    window.cancelAnimationFrame(focusRafRef.current);
    focusRafRef.current = window.requestAnimationFrame(() => {
      const list = listRef.current;
      if (!list || document.activeElement !== document.body) return;
      const row = neighbor && list.querySelector<HTMLElement>('.topic-row[data-topic-id="' + escapeTopicId(neighbor) + '"]');
      (row || list.querySelector<HTMLElement>(".topic-row[data-topic-id]"))?.focus({ preventScroll: true });
    });
  }, [onTogglePin, listRef]);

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

  const scrollToPinnedTopic = useCallback((id?: string) => {
    expandSection("pinned");
    window.cancelAnimationFrame(pinnedFrame.current);
    pinnedFrame.current = window.requestAnimationFrame(() => {
      const el = pinnedSectionRef.current;
      const row = id && el?.querySelector<HTMLElement>('[data-topic-id="' + escapeTopicId(id) + '"]');
      if (row) row.scrollIntoView({ block: "nearest" });
      else el?.scrollIntoView({ block: "start" });
    });
  }, [expandSection, pinnedSectionRef]);

  return {
    showCtxToast,
    handleTogglePinSafe,
    handleReorderSafe,
    scrollToPinnedTopic,
  };
}
