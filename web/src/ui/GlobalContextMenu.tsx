import {
  Suspense,
  lazy,
  useEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import {
  buildStandardEditMenuEntries,
  dispatchDocumentContextMenu,
  getContextMenuState,
  isTextInputType,
  readClipboardPlainText,
  subscribeContextMenu,
  type ContextMenuEntry,
  type EditableFieldSnapshot,
  type FallbackContextMenuDecision,
} from "../lib/contextMenu";
import { useI18n } from "../lib/i18n";
import { writeTextToClipboard } from "../lib/messageCopy";
import { readCleanSelectionText } from "../lib/selectionText";
import { openExternalLink, parseSafeExternalURL } from "../lib/openRouter";
import { toast } from "../lib/toast";

const GlobalContextMenuSurface = lazy(() =>
  import("./GlobalContextMenuSurface").then((m) => ({ default: m.GlobalContextMenuSurface })),
);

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

export function GlobalContextMenu() {
  const { L } = useI18n();
  const menu = useSyncExternalStore(
    subscribeContextMenu,
    getContextMenuState,
    getContextMenuState,
  );
  const lRef = useRef(L);
  lRef.current = L;

  useGlobalContextMenuGate(lRef);

  if (!menu) return null;
  return (
    <Suspense fallback={null}>
      <GlobalContextMenuSurface menu={menu} />
    </Suspense>
  );
}
