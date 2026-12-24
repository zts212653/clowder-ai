import type { AccountQuotaWindow } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { quotaTone, useQuotaDisplay } from "../../lib/quotaDisplay";
import { computeQuotaPace } from "../../lib/quotaPace";
import { QuotaBar } from "../../ui/QuotaBar";
import { fmtResetShort, groupWindows } from "./accountUtils";

export function QuotaDetails({
  windows,
  compact = false,
}: {
  windows: AccountQuotaWindow[];
  compact?: boolean;
}) {
  const { L } = useI18n();
  const remaining = useQuotaDisplay();
  const groups = groupWindows(windows);
  return (
    <div className="acct-quota-list" data-cols={groups.size >= 2 ? "2" : "1"}>
      {Array.from(groups, ([key, items]) => (
        <div key={key} className="acct-q-group">
          {items[0].group && <div className="acct-q-group-label">{key}</div>}
          {items.map((w) => {
            const textOnly = w.display && w.usedPercent === 0;
            const tone = quotaTone(w.usedPercent);
            const pace = computeQuotaPace(w, remaining);
            const pct =
              (remaining ? L("剩余 ", "Remaining ") : L("已用 ", "Used ")) +
              Math.round((remaining ? 100 - w.usedPercent : w.usedPercent) * 10) / 10 +
              "%";
            return (
              <div key={w.name} className="acct-q-win" title={pace?.tooltip}>
                <div className="acct-q-head">
                  <span className="acct-q-name">{w.name}</span>
                  {w.resetsAt && (
                    <span className="acct-q-reset" title={fmtResetShort(w.resetsAt, false)}>
                      · {fmtResetShort(w.resetsAt, compact)}
                    </span>
                  )}
                  <span className={`acct-q-pct${textOnly ? "" : ` is-${tone}`}`} title={textOnly ? undefined : pct}>
                    {textOnly ? w.display : pct}
                  </span>
                </div>
                {!textOnly && (
                  <QuotaBar
                    fillPct={remaining ? 100 - w.usedPercent : w.usedPercent}
                    tone={tone}
                    pace={pace}
                    haloColor="var(--card)"
                  />
                )}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

export function QuotaSummary({ windows }: { windows: AccountQuotaWindow[] }) {
  const { L } = useI18n();
  const remaining = useQuotaDisplay();
  const peaks = Array.from(groupWindows(windows), ([key, items]) => {
    const peak = items.reduce((a, b) => (a.usedPercent >= b.usedPercent ? a : b));
    return [key, peak] as const;
  });
  return (
    <div className="acct-summary">
      {peaks.map(([key, w]) => (
        <span key={key} className="acct-mini" data-used={w.usedPercent > 0} title={key + " · " + w.name}>
          {key.replace(/ models$/i, "").replace("Claude and GPT", "Claude & GPT")}
          {w.display && !w.usedPercent ? (
            w.display
          ) : (
            <>
              <QuotaBar
                fillPct={remaining ? 100 - w.usedPercent : w.usedPercent}
                tone={quotaTone(w.usedPercent)}
                pace={null}
              />
              <b>
                {remaining ? L("剩余 ", "Remaining ") : L("已用 ", "Used ")}
                {Math.round((remaining ? 100 - w.usedPercent : w.usedPercent) * 10) / 10}%
              </b>
            </>
          )}
        </span>
      ))}
    </div>
  );
}
