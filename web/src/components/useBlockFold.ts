import { useLayoutEffect, useState, type RefObject } from "react";
import { visibleBlockCount } from "../lib/blockFold";
import { useAppearanceFeature } from "../lib/appearance";

export function useBlockFold(ref: RefObject<HTMLDivElement | null>, settled: boolean, text?: string) {
  // Mixed process and message sections keep the host’s native height folding.
  const enabled = useAppearanceFeature("foldByBlock") && text !== undefined;
  const [remaining, setRemaining] = useState(0);
  useLayoutEffect(() => {
    if (!enabled || !settled) return;
    const root = ref.current?.querySelector(":scope > .msg-body > .md-root");
    if (!root || Array.from(root.childNodes).some(n => n.nodeType === Node.TEXT_NODE && n.textContent?.trim())) {
      setRemaining(0);
      return;
    }
    // Use the already sanitized DOM. Never parse a partial Markdown document.
    const blocks = Array.from(root.children);
    const end = visibleBlockCount(blocks);
    setRemaining(blocks.length - end);
    if (end === blocks.length) return;
    const last = blocks[end - 1];
    last.setAttribute("data-fold-cut", "");
    return () => last.removeAttribute("data-fold-cut");
  }, [enabled, ref, settled, text]);
  return enabled && settled ? remaining : null;
}
