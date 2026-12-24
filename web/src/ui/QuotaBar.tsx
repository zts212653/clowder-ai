import type { CSSProperties } from "react";
import type { QuotaPaceResult, QuotaPaceStatus } from "../lib/quotaPace";
import "./QuotaBar.css";

export type QuotaBarTone = "ok" | "warn" | "danger";

const FILL_TONE_CLASS: Record<QuotaBarTone, string> = {
  ok: "quota-bar-fill is-ok",
  warn: "quota-bar-fill is-warn",
  danger: "quota-bar-fill is-danger",
};

const PACE_KNOB_CLASS: Record<QuotaPaceStatus, string> = {
  fast: "quota-bar-knob is-fast",
  slow: "quota-bar-knob is-slow",
  even: "quota-bar-knob is-even",
};

const PACE_SLOT_CLASS: Record<QuotaPaceStatus, string> = {
  fast: "quota-pace-slot is-fast",
  slow: "quota-pace-slot is-slow",
  even: "quota-pace-slot is-even",
};

interface QuotaBarProps {
  fillPct: number;
  tone: QuotaBarTone;
  pace: QuotaPaceResult | null;
  /** Keep the right-side pace slot reserved so sibling bars in the same card align. */
  reservePaceSlot?: boolean;
  haloColor?: string;
}

export function QuotaBar({
  fillPct,
  tone,
  pace,
  reservePaceSlot = false,
  haloColor,
}: QuotaBarProps) {
  const clampedFill = Math.min(100, Math.max(0, fillPct));
  const style = haloColor
    ? ({ "--quota-bar-halo": haloColor } as CSSProperties)
    : undefined;

  return (
    <div className="quota-bar-row" style={style} title={pace?.tooltip}>
      <div className="quota-bar-track">
        <div className="quota-bar-clip">
          <div
            className={FILL_TONE_CLASS[tone]}
            style={{ width: `${clampedFill}%` }}
          />
        </div>
        {pace && (
          <span
            className={PACE_KNOB_CLASS[pace.status]}
            style={{ left: `${pace.markerPct}%` }}
            aria-hidden="true"
          />
        )}
      </div>
      {(pace || reservePaceSlot) && (
        <span
          className={pace ? PACE_SLOT_CLASS[pace.status] : "quota-pace-slot"}
          aria-hidden={pace ? undefined : true}
        >
          {pace ? pace.label : ""}
        </span>
      )}
    </div>
  );
}
