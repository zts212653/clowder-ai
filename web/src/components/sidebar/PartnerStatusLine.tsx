import { useEffect, useState } from "react";
import { WorkingIndicator } from "../../ui/WorkingIndicator";

export interface PartnerStatus {
  text: string;
  tone: "" | "is-organizing" | "is-unread";
}

const FADE_OUT_MS = 300;
const EMPTY: PartnerStatus = { text: "", tone: "" };

/** Second line of the companion card. It keeps its last words while fading out, then drops them with their animation. */
export function PartnerStatusLine({ text, tone }: PartnerStatus) {
  const [last, setLast] = useState<PartnerStatus>({ text, tone });
  useEffect(() => {
    if (text) {
      setLast({ text, tone });
      return;
    }
    const timer = window.setTimeout(() => setLast(EMPTY), FADE_OUT_MS);
    return () => window.clearTimeout(timer);
  }, [text, tone]);
  const shown = text ? { text, tone } : last;
  return (
    <span className={`sb-partner-sub ${shown.tone}`.trim()} aria-hidden={!text}>
      {shown.tone === "is-organizing" && <WorkingIndicator size={12} />}
      <span className="sb-partner-sub-text">{shown.text}</span>
    </span>
  );
}
