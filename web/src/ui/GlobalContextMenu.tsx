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
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import {
  buildStandardEditMenuEntries,
  clampContextMenuPosition,
  closeContextMenu,
  dispatchDocumentContextMenu,
  getContextMenuState,
  isTextInputType,
  readClipboardPlainText,
  resolveContextMenuKeyEvent,
  subscribeContextMenu,
  type ContextMenuEntry,
  type ContextMenuIcon,
  type EditableFieldSnapshot,
  type FallbackContextMenuDecision,
} from "../lib/contextMenu";
import { useI18n } from "../lib/i18n";
import { writeTextToClipboard } from "../lib/messageCopy";
import { readCleanSelectionText } from "../lib/selectionText";
import { openExternalLink, parseSafeExternalURL } from "../lib/openRouter";
import { computeVerticalFocusIndex } from "../lib/sidebarKeyboard";
import { toast } from "../lib/toast";
import { ChatBubbleIcon } from "./ChatBubbleIcon";
import "./GlobalContextMenu.css";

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

interface EditableFieldDomTarget {
  el: HTMLInputElement | HTMLTextAreaElement;
  start: number;
  end: number;
  snapshot: EditableFieldSnapshot;
}

function resolveEditableFieldDomTarget(rawTarget: EventTarget | null): EditableFieldDomTarget | null {
  const el =
    rawTarget instanceof HTMLElement
      ? rawTarget
      : rawTarget instanceof Node
        ? rawTarget.parentElement
        : null;
  const field = el?.closest<HTMLInputElement | HTMLTextAreaElement>("input, textarea");
  if (!field) return null;
  const isInput = field.tagName === "INPUT";
  const inputType = isInput ? (field as HTMLInputElement).type : null;
  if (isInput && !isTextInputType(inputType)) return null;
  const start = field.selectionStart ?? 0;
  const end = field.selectionEnd ?? start;
  return {
    el: field,
    start,
    end,
    snapshot: {
      tagName: field.tagName,
      inputType,
      readOnly: field.readOnly,
      disabled: field.disabled,
      hasSelection: end > start,
      hasValue: field.value.length > 0,
    },
  };
}

function trySetSelectionRange(
  el: HTMLInputElement | HTMLTextAreaElement,
  start: number,
  end: number,
): void {
  try {
    el.setSelectionRange(start, end);
  } catch {
    // Some input types (e.g. email/number) disallow programmatic selection ranges.
  }
}

function replaceTextFieldRange(
  el: HTMLInputElement | HTMLTextAreaElement,
  start: number,
  end: number,
  replacement: string,
): void {
  el.focus({ preventScroll: true });
  trySetSelectionRange(el, start, end);
  // Prefer execCommand('insertText') when supported so React controlled state and native Undo stay in sync.
  if (typeof document.execCommand === "function") {
    try {
      if (document.execCommand("insertText", false, replacement)) return;
    } catch {
      // Fall through to native setter dispatch.
    }
  }
  const proto =
    el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  const nextVal = el.value.slice(0, start) + replacement + el.value.slice(end);
  if (setter) setter.call(el, nextVal);
  else el.value = nextVal;
  const caret = start + replacement.length;
  trySetSelectionRange(el, caret, caret);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function buildFieldContextEntries(
  target: EditableFieldDomTarget,
  decision: Extract<FallbackContextMenuDecision, { kind: "editable" }>,
  L: (zh: string, en: string) => string,
): ContextMenuEntry[] {
  return buildStandardEditMenuEntries({
    labels: {
      cut: L("剪切", "Cut"),
      copy: L("复制", "Copy"),
      paste: L("粘贴", "Paste"),
      selectAll: L("全选", "Select all"),
    },
    canCut: decision.canCut,
    canCopy: decision.canCopy,
    canPaste: decision.canPaste,
    canSelectAll: decision.canSelectAll,
    onCut: async () => {
      const text = target.el.value.slice(target.start, target.end);
      if (!text) return;
      const ok = await writeTextToClipboard(text);
      if (!ok) {
        toast.error(L("剪切失败", "Cut failed"));
        return;
      }
      replaceTextFieldRange(target.el, target.start, target.end, "");
    },
    onCopy: async () => {
      const text = target.el.value.slice(target.start, target.end);
      if (!text) return;
      const ok = await writeTextToClipboard(text);
      if (!ok) toast.error(L("复制失败", "Copy failed"));
      target.el.focus({ preventScroll: true });
      trySetSelectionRange(target.el, target.start, target.end);
    },
    onPaste: async () => {
      const text = await readClipboardPlainText();
      if (text === null) {
        toast.info(L("浏览器限制剪贴板读取，请用快捷键粘贴", "Clipboard read blocked — use keyboard paste"));
        return;
      }
      // Never wipe an active selection when clipboard text is empty.
      if (!text) {
        target.el.focus({ preventScroll: true });
        return;
      }
      replaceTextFieldRange(target.el, target.start, target.end, text);
    },
    onSelectAll: () => {
      target.el.focus({ preventScroll: true });
      target.el.select();
    },
  });
}

function buildLinkFallbackEntries(
  url: string,
  selectedText: string,
  L: (zh: string, en: string) => string,
): ContextMenuEntry[] {
  const items: ContextMenuEntry[] = [
    {
      kind: "item",
      id: "link-open",
      label: L("在默认浏览器中打开", "Open in default browser"),
      icon: "external",
      onSelect: () => {
        void openExternalLink(url);
      },
    },
    {
      kind: "item",
      id: "link-copy",
      label: L("复制链接地址", "Copy link address"),
      icon: "copy",
      onSelect: async () => {
        const ok = await writeTextToClipboard(url);
        if (ok) toast.success(L("已复制链接", "Link copied"));
        else toast.error(L("复制失败", "Copy failed"));
      },
    },
  ];
  if (selectedText.trim()) {
    items.push(
      { kind: "separator" },
      {
        kind: "item",
        id: "selection-copy",
        label: L("复制选中文字", "Copy selection"),
        icon: "copy",
        onSelect: async () => {
          const ok = await writeTextToClipboard(selectedText);
          if (ok) toast.success(L("已复制", "Copied"));
          else toast.error(L("复制失败", "Copy failed"));
        },
      },
    );
  }
  return items;
}

function useGlobalContextMenuGate(
  lRef: React.MutableRefObject<(zh: string, en: string) => string>,
) {
  useEffect(() => {
    const onDocumentContextMenu = (e: MouseEvent) => {
      const L = lRef.current;
      const targetEl =
        e.target instanceof Element
          ? e.target
          : e.target instanceof Node
            ? e.target.parentElement
            : null;
      const editable = resolveEditableFieldDomTarget(e.target);
      const linkUrl =
        parseSafeExternalURL(
          targetEl?.closest<HTMLAnchorElement>("a[href]")?.getAttribute("href") ?? undefined,
        )?.url ?? null;
      const selectedText = readCleanSelectionText(window.getSelection());

      dispatchDocumentContextMenu(
        e,
        {
          editable: editable
            ? { snapshot: editable.snapshot, target: editable, returnFocusEl: editable.el }
            : null,
          linkUrl,
          selectedText,
        },
        {
          buildEditableItems: (target, decision) => buildFieldContextEntries(target, decision, L),
          buildLinkItems: (url, sel) => buildLinkFallbackEntries(url, sel, L),
          buildSelectionItems: (textToCopy) => [
            {
              kind: "item",
              id: "selection-copy",
              label: L("复制", "Copy"),
              icon: "copy",
              onSelect: async () => {
                const ok = await writeTextToClipboard(textToCopy);
                if (ok) toast.success(L("已复制", "Copied"));
                else toast.error(L("复制失败", "Copy failed"));
              },
            },
          ],
          labels: {
            editable: L("编辑菜单", "Edit menu"),
            link: L("链接菜单", "Link menu"),
            selection: L("选中文本菜单", "Selection menu"),
          },
        },
      );
    };
    document.addEventListener("contextmenu", onDocumentContextMenu);
    return () => {
      document.removeEventListener("contextmenu", onDocumentContextMenu);
    };
  }, [lRef]);
}

function getEnabledMenuButtons(container: HTMLElement | null): HTMLButtonElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'),
  );
}

function useGlobalContextMenuDismiss(
  menu: ReturnType<typeof getContextMenuState>,
  menuRef: React.RefObject<HTMLDivElement | null>,
) {
  useEffect(() => {
    if (!menu) return;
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
  }, [menu, menuRef]);
}

export function GlobalContextMenu() {
  const { L } = useI18n();
  const menu = useSyncExternalStore(
    subscribeContextMenu,
    getContextMenuState,
    getContextMenuState,
  );
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const lRef = useRef(L);
  lRef.current = L;

  useGlobalContextMenuGate(lRef);
  useGlobalContextMenuDismiss(menu, menuRef);

  useLayoutEffect(() => {
    if (!menu) {
      setPos(null);
      return;
    }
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

  if (!menu || typeof document === "undefined") return null;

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
