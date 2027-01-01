import { ChevronDown, ChevronRight } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { UsageQuotaCard } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { buildQuotaTrendModel, trendReading, type TrendRange } from "../../lib/quotaTrend";

const colors = ["var(--blue)", "var(--green)", "var(--amber)", "var(--danger)", "var(--effort-5-ink)"];
const ranges: TrendRange[] = ["cycle", "24h", "7d", "30d"];
const percent = (value: number) => Math.round(value * 10) / 10 + "%";

interface Props {
  card: UsageQuotaCard;
  showRemaining: boolean;
  nowMs: number;
  foot?: ReactNode;
}

export function QuotaTrendChart({ card, showRemaining, nowMs, foot }: Props) {
  const { L } = useI18n();
  const [open, setOpen] = useState(false);
  const [range, setRange] = useState<TrendRange>("cycle");
  const [group, setGroup] = useState<string>();
  const [hover, setHover] = useState<{ x: number; y: number }>();
  const numeric = (card.windows ?? []).filter(w => !w.display && Number.isFinite(w.usedPercent));
  if (!numeric.length) return foot;
  const groups = [...new Set(numeric.map(w => w.group ?? ""))];
  const current = group !== undefined && groups.includes(group) ? group : groups[0];
  const windows = numeric.filter(w => (w.group ?? "") === current);
  const model = open && buildQuotaTrendModel(windows, range, showRemaining, nowMs, !!card.error, card.readAt);
  const labels = { cycle: L("本周期", "Cycle"), "24h": L("24小时", "24h"), "7d": L("7天", "7d"), "30d": L("30天", "30d") };
  const date = (ms: number) => new Date(ms).toLocaleString(L("zh-CN", "en-US"), {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  function renderPlot({ series, cold, xStartMs, xEndMs }: ReturnType<typeof buildQuotaTrendModel>) {
    const x = (at: number) => 100 * (at - xStartMs) / (xEndMs - xStartMs);
    const target = hover && xStartMs + hover.x / 100 * (xEndMs - xStartMs);
    const readings = series.map(s => target === undefined ? undefined : trendReading(s, target));
    const safe = L("按当前速度可撑至重置", "On track to last until reset");
    const messages = {
      insufficient: "", paused: "", safe, flat: safe,
      exhausted: L("已用完", "Exhausted"), not_started: L("尚未开始", "Not started"),
    };
    return <>
      {card.error && <div>{L("当前显示缓存，预测已暂停", "Showing cached usage. Forecast paused.")}</div>}
      {cold ? !card.error && <div>{L("正在积累走势样本，稍后刷新即可查看", "Collecting samples. Refresh later to see trends.")}</div> : <>
        <div className="quota-trend-plot" onPointerLeave={() => setHover(undefined)}
          onPointerMove={e => {
            const box = e.currentTarget.getBoundingClientRect();
            setHover({ x: 100 * (e.clientX - box.left) / box.width, y: 100 * (e.clientY - box.top) / box.height });
          }}>
          {[100, 50, 0].map(n => <span key={n} style={{ top: 100 - n + "%" }}>{n}%</span>)}
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            {[0, 50, 100].map(y => <line key={y} x2="100" y1={y} y2={y} stroke="var(--hairline-strong)" />)}
            <line x1={x(nowMs)} x2={x(nowMs)} y2="100" stroke="var(--ink-3)" strokeDasharray="3 3" />
            {series.map((s, i) => (
              <g key={s.key} stroke={colors[i]} strokeWidth="2" fill="none">
                <polyline points={s.points.map(p => x(p.at) + "," + (100 - p.value)).join(" ")} />
                {s.projection && <line strokeDasharray="4 3" x1={x(s.points[s.points.length - 1].at)} y1={100 - s.points[s.points.length - 1].value}
                  x2={x(s.projection.at)} y2={100 - s.projection.value} />}
              </g>
            ))}
            {hover && <path stroke="var(--ink-2)" strokeDasharray="2 2" d={`M${hover.x} 0V100 M0 ${hover.y}H100`} />}
          </svg>
          {hover && readings.some(Boolean) && <div className="usage-tooltip" style={hover.x > 50 ? { left: 0 } : { right: 0 }}>
            {readings.map((p, i) => p && <div key={series[i].key}>
              <b style={{ color: colors[i] }}>{series[i].name} · {percent(p.value)}</b> {date(p.at)}
            </div>)}
          </div>}
        </div>
        <div className="quota-trend-dates"><span>{date(xStartMs)}</span><span>{date(xEndMs)}</span></div>
      </>}
      {windows.length > 5 && <div>{L("显示已用比例最高的 5 项", "Showing the five highest usage percentages")}</div>}
      {series.map((s, i) => (
        <div className="quota-trend-key" key={s.key}>
          <b><i style={{ background: colors[i] }} />{s.name} · {percent(s.value)}</b>
          <span>{s.state === "will_exhaust" && s.etaMs
            ? L(`按此速度，预计 ${date(s.etaMs)} 用完`, `Estimated depletion ${date(s.etaMs)}`)
            : s.state === "flat" && !s.hasReset ? "" : s.state !== "will_exhaust" && messages[s.state]}</span>
        </div>
      ))}
    </>;
  }
  return (
    <div className="quota-trend">
      <div className="quota-trend-head">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          {showRemaining ? L("剩余额度走势", "Quota trend") : L("已用额度走势", "Usage trend")}
        </button>
        {open ? <div>{ranges.map(r => <button type="button" key={r} aria-pressed={range === r}
          onClick={() => setRange(r)}>{labels[r]}</button>)}</div> : foot}
      </div>
      {open && groups.length > 1 && <div className="quota-trend-groups">
        {groups.map(g => <button type="button" key={g} aria-pressed={g === current}
          onClick={() => setGroup(g)}>{g || L("其他", "Other")}</button>)}
      </div>}
      {model && renderPlot(model)}
      {open && foot}
    </div>
  );
}
