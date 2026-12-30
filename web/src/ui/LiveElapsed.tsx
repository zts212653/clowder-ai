import { memo, useEffect, useState } from "react";
import {
  LIVE_ELAPSED_THRESHOLD_MS,
  formatLiveElapsed,
  subscribeElapsedTick,
} from "../lib/liveElapsed";

export interface LiveElapsedProps {
  startMs?: number | null;
  className?: string;
  prefix?: string;
  thresholdMs?: number;
}

/**
 * Isolated leaf counter that subscribes to the shared 1s ticker so live elapsed updates
 * never trigger parent message-row or markdown re-renders.
 */
export const LiveElapsed = memo(function LiveElapsed({
  startMs,
  className,
  prefix,
  thresholdMs = LIVE_ELAPSED_THRESHOLD_MS,
}: LiveElapsedProps) {
  const [text, setText] = useState(() => formatLiveElapsed(startMs, Date.now(), thresholdMs));

  useEffect(() => {
    if (startMs == null || !Number.isFinite(startMs)) {
      setText("");
      return;
    }
    const sync = (nowMs: number) => {
      const next = formatLiveElapsed(startMs, nowMs, thresholdMs);
      setText((prev) => (prev === next ? prev : next));
    };
    sync(Date.now());
    return subscribeElapsedTick(sync);
  }, [startMs, thresholdMs]);

  if (!text) return null;
  return <span className={className}>{prefix ? `${prefix}${text}` : text}</span>;
});
