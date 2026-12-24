import { useEffect, useState, type RefObject } from "react";
import { useI18n } from "../lib/i18n";
import { CHAT_WIDTH_SPEC as spec, showReadingHandles, writeSavedPaneWidth } from "../lib/paneWidth";
import { PaneResizer } from "../ui/PaneResizer";
import "./ReadingHandles.css";

interface Props {
  timeline: RefObject<HTMLDivElement | null>;
  hidden: boolean;
  preference: number;
  onCommit: (width: number) => void;
}

export function ReadingHandles({ timeline, hidden, preference, onCommit }: Props) {
  const { L } = useI18n();
  const [max, setMax] = useState(0);

  useEffect(() => {
    const el = timeline.current;
    if (!el) return;
    const col = el.closest<HTMLElement>(".chat-col");
    if (!col) return;
    const observer = new ResizeObserver(([entry]) => {
      const available = Math.min(spec.maxWidth, Math.floor(entry.contentRect.width));
      col.style.setProperty("--reading-limit", available + "px");
      setMax(available);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      col.style.removeProperty("--reading-limit");
      col.style.removeProperty("--reading-preview");
    };
  }, [timeline]);

  if (!showReadingHandles(max, hidden)) return null;

  const effectiveWidth = Math.min(preference, max);
  const roundedWidth = Math.round(effectiveWidth);
  const tooltip =
    roundedWidth === spec.defaultWidth
      ? L("拖动调整阅读宽度\n双击恢复默认", "Drag to resize reading width\nDouble-click to reset")
      : L(
          `拖动调整阅读宽度\n当前 ${roundedWidth}px · 双击恢复默认`,
          `Drag to resize reading width\nCurrent ${roundedWidth}px · Double-click to reset`,
        );

  const preview = (width: number) =>
    timeline.current?.closest<HTMLElement>(".chat-col")?.style.setProperty("--reading-preview", width + "px");
  const commit = (width: number) => {
    timeline.current?.closest<HTMLElement>(".chat-col")?.style.removeProperty("--reading-preview");
    onCommit(writeSavedPaneWidth(spec, width));
  };

  return (
    <div className="reading-handles">
      <div className="reading-handles-track">
        {(["left", "right"] as const).map((side) => (
          <PaneResizer
            key={side}
            side={side}
            variant="reading"
            label={
              side === "left"
                ? L("调整会话阅读宽度（左侧）", "Adjust reading width (left)")
                : L("调整会话阅读宽度（右侧）", "Adjust reading width (right)")
            }
            tooltip={tooltip}
            width={effectiveWidth}
            minWidth={spec.minWidth}
            maxWidth={max}
            defaultWidth={spec.defaultWidth}
            onChange={preview}
            onCommit={commit}
            onReset={() => commit(spec.defaultWidth)}
          />
        ))}
      </div>
    </div>
  );
}
