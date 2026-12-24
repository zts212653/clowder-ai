import { useEffect, useState } from "react";
import { AGENT_SILENT_THRESHOLD_MS, formatAgentSilentHint } from "./agentSilence";

/**
 * Computes an objective silence duration label ("已 Xm 无新输出") while an agent turn is active.
 * Schedules a low-frequency 15s check ONLY while active, and avoids re-renders unless the label changes.
 */
export function useAgentSilenceHint(
  active: boolean,
  lastEventMs: number | null,
  thresholdMs: number = AGENT_SILENT_THRESHOLD_MS,
): string {
  const [hint, setHint] = useState<string>(() =>
    active ? formatAgentSilentHint(lastEventMs, Date.now(), thresholdMs) : "",
  );

  useEffect(() => {
    if (!active || lastEventMs === null) {
      setHint("");
      return;
    }
    const update = () => {
      const next = formatAgentSilentHint(lastEventMs, Date.now(), thresholdMs);
      setHint((prev) => (prev === next ? prev : next));
    };
    update();
    const timer = window.setInterval(update, 15000);
    return () => window.clearInterval(timer);
  }, [active, lastEventMs, thresholdMs]);

  return active ? hint : "";
}
