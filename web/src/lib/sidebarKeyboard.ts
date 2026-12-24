export type TopicRowKeyAction =
  | "select"
  | "prev"
  | "next"
  | "first"
  | "last"
  | "expand"
  | "collapse"
  | "context-menu"
  | "focus-row"
  | null;

export interface TopicRowKeyInput {
  key: string;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isSelfTarget: boolean;
  isRenaming: boolean;
  hasChildren?: boolean;
  collapsed?: boolean;
}

export function isContextMenuShortcut(e: {
  key: string;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
}): boolean {
  if (e.altKey || e.ctrlKey || e.metaKey) return false;
  return e.key === "ContextMenu" || (e.key === "F10" && Boolean(e.shiftKey));
}

export function computeVerticalFocusIndex(
  currentIndex: number,
  total: number,
  key: string,
  wrap: boolean,
): number | null {
  if (total <= 0) return null;
  if (key === "Home") return 0;
  if (key === "End") return total - 1;
  if (key === "ArrowDown") {
    if (currentIndex < 0) return 0;
    if (currentIndex + 1 < total) return currentIndex + 1;
    return wrap ? 0 : total - 1;
  }
  if (key === "ArrowUp") {
    if (currentIndex < 0) return total - 1;
    if (currentIndex > 0) return currentIndex - 1;
    return wrap ? total - 1 : 0;
  }
  return null;
}

export function resolveTopicRowKeyAction(input: TopicRowKeyInput): TopicRowKeyAction {
  if (input.isRenaming) return null;
  if (!input.isSelfTarget) {
    if (input.key === "Escape" && !input.altKey && !input.ctrlKey && !input.metaKey) {
      return "focus-row";
    }
    return null;
  }
  if (isContextMenuShortcut(input)) return "context-menu";
  if (input.altKey || input.ctrlKey || input.metaKey) return null;

  switch (input.key) {
    case "Enter":
    case " ":
      return "select";
    case "ArrowDown":
      return "next";
    case "ArrowUp":
      return "prev";
    case "Home":
      return "first";
    case "End":
      return "last";
    case "ArrowRight":
      return input.hasChildren && input.collapsed ? "expand" : null;
    case "ArrowLeft":
      return input.hasChildren && !input.collapsed ? "collapse" : null;
    default:
      return null;
  }
}

export function computeAnchorMenuPoint(
  rect: { left: number; right: number; top: number; bottom: number; width: number; height: number },
  align: "row" | "button",
): { x: number; y: number } {
  if (align === "button") {
    return {
      x: Math.round(rect.left),
      y: Math.round(rect.bottom + 4),
    };
  }
  return {
    x: Math.round(rect.left + Math.min(rect.width * 0.65, 180)),
    y: Math.round(rect.top + Math.min(rect.height, 28)),
  };
}
