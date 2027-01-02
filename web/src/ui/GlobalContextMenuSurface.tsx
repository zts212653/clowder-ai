import {
  AtSign,
  CheckSquare,
  ClipboardPaste,
  Copy,
  CornerUpLeft,
  Eraser,
  ExternalLink,
  Eye,
  GitBranch,
  MessageSquareQuote,
  Pause,
  Play,
  RefreshCw,
  Reply,
  Scissors,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  clampContextMenuPosition,
  closeContextMenu,
  resolveContextMenuKeyEvent,
  type ContextMenuIcon,
  type getContextMenuState,
} from "../lib/contextMenu";
import { useI18n } from "../lib/i18n";
import { computeVerticalFocusIndex } from "../lib/sidebarKeyboard";
import { ChatBubbleIcon } from "./ChatBubbleIcon";
import "./GlobalContextMenu.css";

type ActiveMenuState = NonNullable<ReturnType<typeof getContextMenuState>>;

function renderMenuIcon(icon?: ContextMenuIcon) {
  if (!icon) return null;
  const props = { size: 14, className: "ctx-menu-ico", "aria-hidden": true as const };
  switch (icon) {
    case "reply":
      return <Reply {...props} />;
    case "quote":
      return <MessageSquareQuote {...props} />;
    case "copy":
      return <Copy {...props} />;
    case "scissors":
      return <Scissors {...props} />;
    case "clipboard":
      return <ClipboardPaste {...props} />;
    case "check-square":
      return <CheckSquare {...props} />;
    case "at":
      return <AtSign {...props} />;
    case "reuse":
      return <CornerUpLeft {...props} />;
    case "branch":
      return <GitBranch {...props} />;
    case "eye":
      return <Eye {...props} />;
    case "external":
      return <ExternalLink {...props} />;
    case "message":
      return <ChatBubbleIcon {...props} />;
    case "play":
      return <Play {...props} />;
    case "pause":
      return <Pause {...props} />;
    case "refresh":
      return <RefreshCw {...props} />;
    case "eraser":
      return <Eraser {...props} />;
  }
}

function getEnabledMenuButtons(container: HTMLElement | null): HTMLButtonElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'),
  );
}

export function GlobalContextMenuSurface({ menu }: { menu: ActiveMenuState }) {
  const { L } = useI18n();
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    const dismiss = (restoreFocus = false) => {
      const returnEl = restoreFocus ? menu.returnFocusEl : null;
      closeContextMenu();
      if (returnEl && returnEl.isConnected) {
        window.requestAnimationFrame(() => {
          if (returnEl.isConnected) returnEl.focus({ preventScroll: true });
        });
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) return;
      dismiss(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const buttons = getEnabledMenuButtons(menuRef.current);
      const active = document.activeElement as HTMLButtonElement | null;
      const focusedButton = active && buttons.includes(active) ? active : null;
      const action = resolveContextMenuKeyEvent(e, Boolean(focusedButton));
      if (!action) return;
      if (action.kind === "dismiss") {
        dismiss(Boolean(action.restoreFocus));
      } else if (action.kind === "navigate" && action.key && buttons.length > 0) {
        const curIdx = focusedButton ? buttons.indexOf(focusedButton) : -1;
        const nextIdx = computeVerticalFocusIndex(curIdx, buttons.length, action.key, true);
        if (nextIdx !== null) buttons[nextIdx]?.focus();
      } else if (action.kind === "activate-focused" && focusedButton) {
        focusedButton.click();
      }
    };
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && menuRef.current?.contains(e.target)) return;
      dismiss(false);
    };
    const onWindowDismiss = () => dismiss(false);

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onWindowDismiss);
    window.addEventListener("blur", onWindowDismiss);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onWindowDismiss);
      window.removeEventListener("blur", onWindowDismiss);
    };
  }, [menu]);

  useLayoutEffect(() => {
    const el = menuRef.current;
    const width = el?.offsetWidth ?? 200;
    const height = el?.offsetHeight ?? 180;
    setPos(
      clampContextMenuPosition(
        menu.x,
        menu.y,
        { width, height },
        { width: window.innerWidth, height: window.innerHeight },
      ),
    );
  }, [menu]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      tabIndex={-1}
      className="ctx-menu"
      aria-label={menu.ariaLabel || L("右键菜单", "Context menu")}
      style={{
        left: pos?.left ?? menu.x,
        top: pos?.top ?? menu.y,
        visibility: pos ? "visible" : "hidden",
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="ctx-menu-group">
        {menu.items.map((entry, idx) => {
          if (entry.kind === "separator") {
            return <div key={`sep-${idx}`} className="ctx-menu-sep" role="separator" />;
          }
          return (
            <button
              key={entry.id}
              type="button"
              role="menuitem"
              className="ctx-menu-item"
              disabled={entry.disabled}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                if (entry.disabled) return;
                closeContextMenu();
                void entry.onSelect();
              }}
            >
              {renderMenuIcon(entry.icon)}
              <span className="ctx-menu-label">{entry.label}</span>
            </button>
          );
        })}
      </div>
    </div>,
    document.body,
  );
}
