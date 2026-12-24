import { useMemo, useState } from "react";
import type { UsageBucket } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { fmtMoney, fmtNum } from "./usageFormat";

export interface OverviewBarChartProps {
  buckets: UsageBucket[];
  hourly: boolean;
  currency: "USD" | "CNY";
  usdToCny: number;
  onSelectBucket: (key: string) => void;
}

function OverviewBarTooltip({
  hovered,
  hoverIdx,
  totalBuckets,
  currency,
  usdToCny,
}: {
  hovered: UsageBucket;
  hoverIdx: number;
  totalBuckets: number;
  currency: "USD" | "CNY";
  usdToCny: number;
}) {
  const { L } = useI18n();
  const n = Math.max(1, totalBuckets);
  const alignRight = hoverIdx > totalBuckets * 0.65;
  return (
    <div
      className="usage-tooltip"
      style={{
        top: 28,
        left: alignRight ? undefined : `${Math.min(72, (hoverIdx / n) * 100)}%`,
        right: alignRight ? `${Math.min(72, ((n - hoverIdx - 1) / n) * 100)}%` : undefined,
      }}
    >
      <div className="usage-tooltip-title">{hovered.key.replace("T", " ")}</div>
      <div className="usage-tooltip-row">
        <span className="usage-tooltip-k">{L("总 Token", "Total Tokens")}</span>
        <span className="usage-tooltip-v">{fmtNum(hovered.totalTokens)}</span>
      </div>
      <div className="usage-tooltip-row">
        <span className="usage-tooltip-k">{L("输入 / 输出", "Input / Output")}</span>
        <span className="usage-tooltip-v">
          {fmtNum(hovered.inputTokens)} / {fmtNum(hovered.outputTokens)}
        </span>
      </div>
      <div className="usage-tooltip-row">
        <span className="usage-tooltip-k">{L("缓存读 / 写", "Cache Read / Write")}</span>
        <span className="usage-tooltip-v">
          {fmtNum(hovered.cacheReadTokens)} / {fmtNum(hovered.cacheWriteTokens)}
        </span>
      </div>
      <div className="usage-tooltip-row">
        <span className="usage-tooltip-k">{L("调用次数", "Calls")}</span>
        <span className="usage-tooltip-v">{L(`${hovered.calls} 次`, `${hovered.calls}`)}</span>
      </div>
      <div className="usage-tooltip-row">
        <span className="usage-tooltip-k">{L("估算花费", "Est. Cost")}</span>
        <span className="usage-tooltip-v">{fmtMoney(hovered.costUsd, currency, usdToCny)}</span>
      </div>
    </div>
  );
}

function OverviewBarsSvg({
  buckets,
  maxVal,
  onHover,
  onSelectBucket,
}: {
  buckets: UsageBucket[];
  maxVal: number;
  onHover: (idx: number) => void;
  onSelectBucket: (key: string) => void;
}) {
  const W = 1000;
  const H = 160;
  const slot = W / Math.max(1, buckets.length);
  const barW = Math.max(3, Math.min(34, slot * 0.74));

  return (
    <svg className="usage-bars-svg" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
      {buckets.map((b, i) => {
        const totalH = b.totalTokens > 0 ? Math.max(3, (b.totalTokens / maxVal) * (H - 8)) : 0;
        const outRatio = b.totalTokens > 0 ? b.outputTokens / b.totalTokens : 0;
        const capH = b.outputTokens > 0 ? Math.max(2.5, Math.min(totalH, totalH * outRatio)) : 0;
        const x = i * slot + (slot - barW) / 2;
        const y = H - totalH;
        return (
          <g
            key={b.key}
            className="usage-bar-hit"
            onMouseEnter={() => onHover(i)}
            onClick={() => onSelectBucket(b.key)}
          >
            <rect x={i * slot} y={0} width={slot} height={H} fill="transparent" />
            {totalH > 0 && (
              <>
                <rect className="usage-bar-main" x={x} y={y} width={barW} height={totalH} rx={2.5} />
                {capH > 0 && <rect className="usage-bar-cap" x={x} y={y} width={barW} height={capH} rx={2} />}
              </>
            )}
          </g>
        );
      })}
    </svg>
  );
}

export function OverviewBarChart({
  buckets,
  hourly,
  currency,
  usdToCny,
  onSelectBucket,
}: OverviewBarChartProps) {
  const { L } = useI18n();
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const maxVal = useMemo(() => Math.max(1, ...buckets.map((b) => b.totalTokens)), [buckets]);

  const axisMarks = useMemo(() => {
    if (buckets.length === 0) return [];
    const step = Math.max(1, Math.floor((buckets.length - 1) / 5));
    const indices: number[] = [];
    for (let i = 0; i < buckets.length; i += step) indices.push(i);
    if (indices[indices.length - 1] !== buckets.length - 1) {
      indices.push(buckets.length - 1);
    }
    return indices.map((i) => buckets[i].label);
  }, [buckets]);

  const hovered = hoverIdx !== null ? buckets[hoverIdx] : null;

  return (
    <section className="usage-card">
      <div className="usage-chart-wrap" onMouseLeave={() => setHoverIdx(null)}>
        <div className="usage-chart-header">
          <div>
            <span className="usage-chart-title">
              {hourly ? L("按小时消耗", "Hourly Usage") : L("每日消耗", "Daily Usage")}
            </span>
            <span className="usage-chart-sub">
              {L("淡色：输入与缓存 · 深色帽：输出", "Light: input & cache · Dark cap: output")}
              {!hourly ? L(" · 点击柱条下钻当天明细", " · Click a bar to filter that day") : ""}
            </span>
          </div>
          <span className="usage-chart-max">
            {L(`峰值 ${fmtNum(maxVal)}`, `Peak ${fmtNum(maxVal)}`)}
          </span>
        </div>

        <OverviewBarsSvg
          buckets={buckets}
          maxVal={maxVal}
          onHover={setHoverIdx}
          onSelectBucket={onSelectBucket}
        />

        <div className="usage-axis-labels">
          {axisMarks.map((lbl, idx) => (
            <span key={`${lbl}-${idx}`}>{lbl}</span>
          ))}
        </div>

        {hovered && hoverIdx !== null && (
          <OverviewBarTooltip
            hovered={hovered}
            hoverIdx={hoverIdx}
            totalBuckets={buckets.length}
            currency={currency}
            usdToCny={usdToCny}
          />
        )}
      </div>
    </section>
  );
}
