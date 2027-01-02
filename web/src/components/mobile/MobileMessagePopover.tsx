import { AtSign, Check, Copy, CornerUpLeft, Heart, Info, Reply, Trash2 } from "lucide-react";
import { ChatBubbleIcon } from "../../ui/ChatBubbleIcon";
import { useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { useI18n } from "../../lib/i18n";
import "./MobileMessagePopover.css";

export function MobileCatMessageFooter({
  hasCopyableBody,
  hasMetaInfo = false,
  copied,
  infoOpen = false,
  onCopy,
  onQuote,
  onToggleInfo,
}: {
  hasCopyableBody: boolean;
  hasMetaInfo?: boolean;
  copied: boolean;
  infoOpen?: boolean;
  onCopy: () => void;
  onQuote?: () => void;
  onToggleInfo?: () => void;
}) {
  const { L } = useI18n();
  if (!hasCopyableBody && !hasMetaInfo && !onQuote) return null;
  return (
    <div className="m-msg-cat-footer">
      {hasCopyableBody && (
        <button
          type="button"
          className={`m-msg-cat-foot-btn${copied ? " is-copied" : ""}`}
          aria-label={copied ? L("已复制", "Copied") : L("复制回复", "Copy reply")}
          onClick={onCopy}
        >
          {copied ? <Check size={12.5} /> : <Copy size={12.5} />}
          <span>{copied ? L("已复制", "Copied") : L("复制", "Copy")}</span>
        </button>
      )}
      {onQuote && (
        <button
          type="button"
          className="m-msg-cat-foot-btn"
          aria-label={L("引用这条消息", "Quote this message")}
          onClick={onQuote}
        >
          <Reply size={12.5} />
          <span>{L("引用", "Quote")}</span>
        </button>
      )}
      {hasMetaInfo && onToggleInfo && (
        <button
          type="button"
          className={`m-msg-cat-foot-btn${infoOpen ? " is-active" : ""}`}
          aria-label={L("查看模型与用量", "View model & usage")}
          aria-expanded={infoOpen}
          onClick={onToggleInfo}
        >
          <Info size={12.5} />
          <span>{L("用量", "Usage")}</span>
        </button>
      )}
    </div>
  );
}

export interface MobileMessageActionPopoverProps {
  align: "self" | "peer";
  timeLabel: string;
  copied: boolean;
  canCopy: boolean;
  onCopy: () => void;
  onEdit?: () => void;
  onMention?: () => void;
  onQuote?: () => void;
  onSaveSticker?: () => void;
  onDelete?: () => void;
  anchorRef: RefObject<HTMLElement | null>;
}

/**
 * High-contrast anchored floating action capsule (Scheme A) shown when tapping a human bubble.
 * Measures sibling bubble & scroll container bounds before writing position to flip cleanly
 * above/below the bubble and clamp horizontally within the message row.
 */
export function MobileMessageActionPopover({
  align,
  timeLabel,
  copied,
  canCopy,
  onCopy,
  onEdit,
  onMention,
  onQuote,
  onSaveSticker,
  onDelete,
  anchorRef,
}: MobileMessageActionPopoverProps) {
  const { L } = useI18n();
  const popRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const pop = popRef.current;
    const bubble = anchorRef.current;
    if (!pop || !bubble) return;
    const row = pop.offsetParent as HTMLElement | null;
    const timeline = pop.closest<HTMLElement>(".m-timeline");
    if (!row) return;

    const position = () => {
      const rowRect = row.getBoundingClientRect();
      const bRect = bubble.getBoundingClientRect();
      const tlRect = timeline?.getBoundingClientRect();
      const popW = pop.offsetWidth;
      const popH = pop.offsetHeight;

      const spaceAbove = tlRect ? bRect.top - tlRect.top : bRect.top;
      const topPx =
        spaceAbove >= popH + 14
          ? bRect.top - rowRect.top - popH - 7
          : bRect.bottom - rowRect.top + 7;

      const rawLeft =
        align === "self"
          ? bRect.right - rowRect.left - popW
          : bRect.left - rowRect.left;
      const maxLeft = Math.max(0, row.clientWidth - popW);
      const clampedLeft = Math.max(0, Math.min(rawLeft, maxLeft));

      pop.style.top = `${Math.round(topPx)}px`;
      pop.style.left = `${Math.round(clampedLeft)}px`;
    };

    position();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(position);
    observer.observe(row);
    observer.observe(pop);
    return () => observer.disconnect();
  }, [align, anchorRef, canCopy, copied, onDelete, onEdit, onMention, onQuote, onSaveSticker, timeLabel]);

  const actions: Array<{
    key: string;
    label: string;
    icon: ReactNode;
    onClick: () => void;
    copied?: boolean;
  }> = [];

  if (canCopy) {
    actions.push({
      key: "copy",
      label: copied ? L("已复制", "Copied") : L("复制", "Copy"),
      icon: copied ? <Check size={13} /> : <Copy size={13} />,
      onClick: onCopy,
      copied,
    });
  }
  if (onEdit) {
    actions.push({
      key: "edit",
      label: L("重编", "Edit"),
      icon: <CornerUpLeft size={13} />,
      onClick: onEdit,
    });
  }
  if (onMention) {
    actions.push({
      key: "mention",
      label: L("点名", "Mention"),
      icon: <AtSign size={13} />,
      onClick: onMention,
    });
  }
  if (onQuote) {
    actions.push({
      key: "quote",
      label: L("引用", "Quote"),
      icon: <ChatBubbleIcon size={13} />,
      onClick: onQuote,
    });
  }
  if (onSaveSticker) {
    actions.push({
      key: "save-sticker",
      label: L("收藏表情", "Save"),
      icon: <Heart size={13} />,
      onClick: onSaveSticker,
    });
  }
  if (onDelete) {
    actions.push({
      key: "delete",
      label: L("删除", "Delete"),
      icon: <Trash2 size={13} />,
      onClick: onDelete,
    });
  }

  if (actions.length === 0 && !timeLabel) return null;

  return (
    <div
      ref={popRef}
      className="m-msg-popover"
      role="menu"
      aria-label={L("消息操作", "Message actions")}
      data-no-bubble-tap="true"
      onClick={(e) => e.stopPropagation()}
    >
      {actions.map((act, idx) => (
        <span key={act.key} className="m-msg-pop-slot">
          {idx > 0 && <span className="m-msg-pop-div" aria-hidden="true" />}
          <button
            type="button"
            role="menuitem"
            className={`m-msg-pop-btn${act.copied ? " is-copied" : ""}`}
            onClick={act.onClick}
          >
            {act.icon}
            <span>{act.label}</span>
          </button>
        </span>
      ))}
      {timeLabel && (
        <>
          {actions.length > 0 && <span className="m-msg-pop-div" aria-hidden="true" />}
          <span className="m-msg-pop-time">{timeLabel}</span>
        </>
      )}
    </div>
  );
}

/**
 * Enables iMessage-style horizontal swipe-left gesture on the mobile timeline to peek every
 * message's exact timestamp on the right edge without triggering React re-renders during drag.
 * Skips drags starting inside horizontally scrollable regions (code blocks, tables, strips).
 */
export function useMobileSwipeTimePeek(
  timelineRef: RefObject<HTMLElement | null>,
  stageRef: RefObject<HTMLDivElement | null>,
  onSwipeStart: () => void,
) {
  const onSwipeStartRef = useRef(onSwipeStart);
  onSwipeStartRef.current = onSwipeStart;

  useEffect(() => {
    const timeline = timelineRef.current;
    const stage = stageRef.current;
    if (!timeline || !stage) return;

    let startX = 0;
    let startY = 0;
    let tracking = false;
    let peeking = false;

    const reset = () => {
      if (peeking) {
        peeking = false;
        stage.classList.remove("is-peeking-time");
      }
      tracking = false;
      startX = 0;
      startY = 0;
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === "mouse") {
        if (e.button !== 0) return;
        const t = e.target as HTMLElement | null;
        // Let mouse drag across message text perform native text selection undisturbed.
        if (t?.closest(".m-msg-user, .m-msg-group-bubble, .m-msg-body")) return;
      }
      const target = e.target as HTMLElement | null;
      if (target?.closest("pre, table, button, input, textarea, .m-att-strip, .m-msg-popover")) {
        return;
      }
      startX = e.clientX;
      startY = e.clientY;
      tracking = true;
      peeking = false;
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!tracking) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!peeking) {
        if (Math.abs(dy) > 14 && Math.abs(dy) >= Math.abs(dx)) {
          tracking = false;
          return;
        }
        if (dx < -16 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          peeking = true;
          stage.classList.add("is-peeking-time");
          onSwipeStartRef.current();
        }
      } else if (dx > -6) {
        peeking = false;
        stage.classList.remove("is-peeking-time");
      }
    };

    timeline.addEventListener("pointerdown", onPointerDown, { passive: true });
    timeline.addEventListener("pointermove", onPointerMove, { passive: true });
    timeline.addEventListener("pointerup", reset, { passive: true });
    timeline.addEventListener("pointercancel", reset, { passive: true });
    timeline.addEventListener("pointerleave", reset, { passive: true });

    return () => {
      stage.classList.remove("is-peeking-time");
      timeline.removeEventListener("pointerdown", onPointerDown);
      timeline.removeEventListener("pointermove", onPointerMove);
      timeline.removeEventListener("pointerup", reset);
      timeline.removeEventListener("pointercancel", reset);
      timeline.removeEventListener("pointerleave", reset);
    };
  }, [timelineRef, stageRef]);
}
