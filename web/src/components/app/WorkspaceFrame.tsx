import { ChevronLeft, PanelLeft } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "../../lib/i18n";
import { useAppearanceFeature } from "../../lib/appearance";

// Keep the same mounted tree, including drafts and scroll positions, when
// switching between the conversation and topic list in a narrow window.
export function WorkspaceFrame({ className, children }: { className: string; children: ReactNode }) {
  const enabled = useAppearanceFeature("compactNavigation");
  const { L } = useI18n();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!enabled) { setOpen(false); return; }
    const wide = window.matchMedia("(min-width: 721px)");
    function reset() { setOpen(false); }
    wide.addEventListener("change", reset);
    return () => wide.removeEventListener("change", reset);
  }, [enabled]);

  return (
    <div
      className={className}
      data-topics-open={enabled && open ? "" : undefined}
      onClick={enabled && open ? (event) => {
        if (!(event.target instanceof Element) || !event.currentTarget.contains(event.target)) return;
        if (event.target.closest(".topic-row, .sb-new-topic-btn, .sb-partner-hit, .nav-rail-btn:not(.nav-rail-locate)")) {
          setOpen(false);
        }
      } : undefined}
      onKeyDown={enabled && open ? (event) => {
        if (event.key !== "Escape" || event.defaultPrevented || !(event.target instanceof Element)) return;
        if (!event.target.closest(".sidebar, .nav-rail, .theme-topics") || event.target.matches("input")) return;
        setOpen(false);
        trigger.current?.focus();
      } : undefined}
    >
      {enabled && (
        <button type="button" ref={trigger} className="theme-topics" aria-expanded={open}
          onClick={() => setOpen(!open)}>
          {open ? <ChevronLeft size={18} /> : <PanelLeft size={17} />}
          {open ? L("返回", "Back") : L("话题", "Topics")}
        </button>
      )}
      {children}
    </div>
  );
}
