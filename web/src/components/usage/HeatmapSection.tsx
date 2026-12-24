import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Locale, UsageHeatmapDay, UsageHeatmapResponse } from "../../lib/api";
import { tr, useI18n } from "../../lib/i18n";
import { TOOLTIP_ANCHOR_GAP_PX, TOOLTIP_VIEWPORT_PAD_PX } from "../../lib/tooltip";
import { fmtMoney, fmtNum, type HeatMetric } from "./usageFormat";

const HEAT_WEEKDAYS_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const HEAT_MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function getHeatWeekdays(locale: Locale): string[] {
  return [
    tr("周日", HEAT_WEEKDAYS_EN[0], locale),
    tr("周一", HEAT_WEEKDAYS_EN[1], locale),
    tr("周二", HEAT_WEEKDAYS_EN[2], locale),
    tr("周三", HEAT_WEEKDAYS_EN[3], locale),
    tr("周四", HEAT_WEEKDAYS_EN[4], locale),
    tr("周五", HEAT_WEEKDAYS_EN[5], locale),
    tr("周六", HEAT_WEEKDAYS_EN[6], locale),
  ];
}

function getHeatAxis(locale: Locale): { row: number; label: string }[] {
  const wd = getHeatWeekdays(locale);
  return [
    { row: 1, label: wd[0] },
    { row: 3, label: wd[2] },
    { row: 5, label: wd[4] },
    { row: 7, label: wd[6] },
  ];
}

function heatDayMeta(
  date: string,
  locale: Locale,
): { dayNum: number; weekday: number; month: number; label: string } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) {
    return null;
  }
  const weekday = utc.getUTCDay();
  const weekdays = getHeatWeekdays(locale);
  return {
    dayNum: Math.floor(utc.getTime() / 86_400_000),
    weekday,
    month,
    label: tr(
      `${year}年${month}月${day}日 ${weekdays[weekday]}`,
      `${HEAT_MONTHS_EN[month - 1]} ${day}, ${year} (${HEAT_WEEKDAYS_EN[weekday]})`,
      locale,
    ),
  };
}

export interface HeatmapSectionProps {
  heatmap: UsageHeatmapResponse;
  metric: HeatMetric;
  onChangeMetric: (m: HeatMetric) => void;
  selectedDay: string;
  onSelectDay: (d: string) => void;
  currency: "USD" | "CNY";
  usdToCny: number;
}

function buildHeatmapLayout(days: UsageHeatmapDay[], locale: Locale) {
  const points = days.flatMap((day) => {
    const meta = heatDayMeta(day.date, locale);
    return meta ? [{ day, meta }] : [];
  });
  points.sort((a, b) => a.meta.dayNum - b.meta.dayNum);
  if (points.length === 0) return { colCount: 0, cells: [], months: [] };
  const baseDay = points[0].meta.dayNum - points[0].meta.weekday;
  const colCount = Math.floor((points[points.length - 1].meta.dayNum - baseDay) / 7) + 1;
  const months: { key: string; col: number; label: string }[] = [];
  for (const { day, meta } of points) {
    const key = day.date.slice(0, 7);
    if (months.length > 0 && months[months.length - 1].key === key) continue;
    months.push({
      key,
      col: Math.floor((meta.dayNum - baseDay) / 7),
      label: tr(`${meta.month}月`, HEAT_MONTHS_EN[meta.month - 1], locale),
    });
  }
  if (months.length > 1 && months[1].col - months[0].col < 3) months.shift();
  return {
    colCount,
    months,
    cells: points.map(({ day, meta }) => ({
      day,
      label: meta.label,
      col: Math.floor((meta.dayNum - baseDay) / 7),
      row: meta.weekday,
    })),
  };
}

function useHeatmapTooltipPosition(
  tip: { day: UsageHeatmapDay; label: string; el: HTMLElement } | null,
  setTip: (next: null) => void,
  currency: "USD" | "CNY",
  usdToCny: number,
) {
  const tipRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const hide = () => setTip(null);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    window.addEventListener("blur", hide);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
      window.removeEventListener("blur", hide);
    };
  }, [setTip]);

  useLayoutEffect(() => {
    const tipEl = tipRef.current;
    if (!tip || !tipEl) return;
    const anchor = tip.el.getBoundingClientRect();
    const width = tipEl.offsetWidth;
    const height = tipEl.offsetHeight;
    const pad = TOOLTIP_VIEWPORT_PAD_PX;
    const gap = TOOLTIP_ANCHOR_GAP_PX;
    let left = anchor.right + gap;
    if (left + width > window.innerWidth - pad) left = anchor.left - gap - width;
    left = Math.max(pad, Math.min(left, window.innerWidth - pad - width));
    let top = anchor.bottom + gap;
    if (top + height > window.innerHeight - pad) top = anchor.top - gap - height;
    top = Math.max(pad, Math.min(top, window.innerHeight - pad - height));
    tipEl.style.left = `${Math.round(left)}px`;
    tipEl.style.top = `${Math.round(top)}px`;
  }, [tip, currency, usdToCny]);

  return tipRef;
}

function heatCellLevel(v: number, maxV: number): string {
  if (v <= 0 || maxV <= 0) return "";
  const ratio = v / maxV;
  if (ratio >= 0.72) return "l4";
  if (ratio >= 0.42) return "l3";
  if (ratio >= 0.16) return "l2";
  return "l1";
}

export function HeatmapSection({
  heatmap,
  metric,
  onChangeMetric,
  selectedDay,
  onSelectDay,
  currency,
  usdToCny,
}: HeatmapSectionProps) {
  const { L, resolvedLocale } = useI18n();
  const [tip, setTip] = useState<{ day: UsageHeatmapDay; label: string; el: HTMLElement } | null>(null);
  const tipRef = useHeatmapTooltipPosition(tip, setTip, currency, usdToCny);
  const heatAxis = useMemo(() => getHeatAxis(resolvedLocale), [resolvedLocale]);
  const layout = useMemo(() => buildHeatmapLayout(heatmap.days, resolvedLocale), [heatmap.days, resolvedLocale]);

  const valOf = (d: UsageHeatmapDay) => (metric === "calls" ? d.calls : metric === "cost" ? d.costUsd : d.tokens);
  const maxV = metric === "calls" ? heatmap.maxCalls : metric === "cost" ? heatmap.maxCost : heatmap.maxTokens;

  return (
    <section className="usage-card">
      <div className="usage-chart-header">
        <div>
          <span className="usage-chart-title">{L("用量热力图", "Activity Heatmap")}</span>
          <span className="usage-chart-sub">
            {L("过去 53 周每日记录 · 点击某天过滤明细", "Past 53 weeks · Click a day to filter requests")}
          </span>
        </div>
        <div className="usage-segs">
          {([["tokens", L("Token", "Tokens")], ["calls", L("调用", "Calls")], ["cost", L("花费", "Cost")]] as const).map(([id, lbl]) => (
            <button key={id} type="button" className={`usage-seg${metric === id ? " is-active" : ""}`} onClick={() => onChangeMetric(id)}>
              {lbl}
            </button>
          ))}
        </div>
      </div>

      <div className="usage-heat-body">
        <div className="usage-heat-weekdays" aria-hidden="true">
          {heatAxis.map((item) => (
            <span key={item.row} className="usage-heat-weekday" style={{ gridRow: item.row }}>
              {item.label}
            </span>
          ))}
        </div>
        <div className="usage-heat-scroll">
          <div className="usage-heat-inner">
            <div className="usage-heat-months" aria-hidden="true">
              {layout.months.map((m) => (
                <span key={m.key} className="usage-heat-month" style={{ left: m.col * 14 }}>{m.label}</span>
              ))}
            </div>
            <div className="usage-heat-grid" style={{ gridTemplateColumns: `repeat(${Math.max(1, layout.colCount)}, 11px)` }}>
              {layout.cells.map(({ day, label, col, row }) => (
                <button
                  key={day.date} type="button"
                  className={`usage-heat-cell ${heatCellLevel(valOf(day), maxV)}${selectedDay === day.date ? " is-selected" : ""}`}
                  style={{ gridColumn: col + 1, gridRow: row + 1 }}
                  onMouseEnter={(e) => setTip({ day, label, el: e.currentTarget })}
                  onMouseLeave={() => setTip(null)}
                  onFocus={(e) => setTip({ day, label, el: e.currentTarget })}
                  onBlur={() => setTip(null)}
                  onClick={() => onSelectDay(day.date)}
                  aria-label={L(
                    `${label}：${fmtNum(day.tokens)} token · ${day.calls} 次调用 · ${fmtMoney(day.costUsd, currency, usdToCny)}`,
                    `${label}: ${fmtNum(day.tokens)} tokens · ${day.calls} calls · ${fmtMoney(day.costUsd, currency, usdToCny)}`,
                  )}
                  aria-pressed={selectedDay === day.date}
                  aria-describedby={tip?.day.date === day.date ? "usage-heat-tooltip" : undefined}
                />
              ))}
            </div>
          </div>
        </div>
      </div>

      <div className="usage-heat-foot">
        <span>{L(`${heatmap.startDate} 至 ${heatmap.endDate}`, `${heatmap.startDate} to ${heatmap.endDate}`)}</span>
        <span className="usage-heat-scale">
          <span>{L("少", "Less")}</span>
          <span className="usage-heat-cell" /><span className="usage-heat-cell l1" /><span className="usage-heat-cell l2" /><span className="usage-heat-cell l3" /><span className="usage-heat-cell l4" />
          <span>{L("多", "More")}</span>
        </span>
      </div>

      {tip && createPortal(
        <div ref={tipRef} id="usage-heat-tooltip" role="tooltip" className="clowder-tooltip-box usage-heat-tooltip">
          <div className="clowder-tooltip-main usage-heat-tooltip-line">{tip.label}</div>
          <div className="clowder-tooltip-sub usage-heat-tooltip-line">
            {L(
              `${fmtNum(tip.day.tokens)} token · ${tip.day.calls} 次调用 · ${fmtMoney(tip.day.costUsd, currency, usdToCny)}`,
              `${fmtNum(tip.day.tokens)} tokens · ${tip.day.calls} calls · ${fmtMoney(tip.day.costUsd, currency, usdToCny)}`,
            )}
          </div>
        </div>,
        document.body,
      )}
    </section>
  );
}
