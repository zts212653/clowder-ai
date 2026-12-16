'use client';

import { useEffect, useId, useState } from 'react';

type BootMode = 'normal' | 'safe';
type SubsystemStatus = 'ok' | 'degraded' | 'skipped';

interface BootSubsystem {
  id: string;
  tier: number;
  status: SubsystemStatus;
  updatedAt?: number;
  errorCode?: string;
  message?: string;
  recoveryHint?: string;
  affectedPath?: string;
}

interface BootStatus {
  mode: BootMode;
  generatedAt?: number;
  degradedCount: number;
  subsystems: BootSubsystem[];
}

const SUBSYSTEM_LABELS: Record<string, string> = {
  'http-listener': 'HTTP 监听',
  'health-routes': '健康检查接口',
  'boot-status-routes': '启动状态接口',
  'session-auth': '会话认证',
  'boot-recovery': '启动恢复',
  'startup-recovery': '启动恢复',
  recovery: '启动恢复',
  diagnostics: '诊断',
  'history-recovery': '历史运行恢复',
  'audit-log': '审计日志',
  'deployment-readiness': '部署就绪检查',
  'deployment-wait-recovery': '部署等待恢复',
  'orphan-chrome-cleanup': '残留浏览器清理',
  'cli-config-sync': 'CLI 配置同步',
  'scheduler-hydration': '调度数据恢复',
  'plugin-host': '插件系统',
  accounts: '账号配置',
  scheduler: '后台调度',
};

const TIER_LABELS: Record<number, string> = {
  0: 'Tier 0 · 内核',
  1: 'Tier 1 · 核心恢复与诊断',
  2: 'Tier 2 · 可选外围',
};

const STATUS_LABELS: Record<SubsystemStatus, string> = {
  ok: '正常',
  degraded: '降级',
  skipped: '已跳过',
};

/*
 * The chat shell is the PDL document, which loads the theme variables (--warn-soft, --fg-strong, --line, ...)
 * and its own base styles instead of the app's Tailwind bundle. Keep this banner self-contained with inline
 * rules that read those theme tokens, so it renders correctly in light and dark themes without new dependencies.
 * The flow rules at the top let the banner take its natural height while #app fills the rest of the viewport,
 * so the banner never covers existing content.
 */
const BOOT_STATUS_STYLES = `
  body:has([data-testid="boot-status-banner"]) { display: flex; flex-direction: column; }
  body:has([data-testid="boot-status-banner"]) #app { flex: 1 1 0%; min-height: 0; height: auto; }
  .boot-status-banner {
    flex: 0 0 auto;
    box-sizing: border-box;
    width: 100%;
    border-bottom: 1px solid color-mix(in oklab, var(--warn) 45%, var(--line));
    background: var(--warn-soft);
    color: var(--fg-strong);
    font: 400 var(--fs-m)/1.55 var(--font-text);
  }
  .boot-status-banner__bar {
    box-sizing: border-box;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 12px;
    width: 100%;
    max-width: 1600px;
    margin: 0 auto;
    padding: 8px 14px;
  }
  .boot-status-banner__dot {
    flex: none;
    align-self: flex-start;
    width: 8px;
    height: 8px;
    margin-top: 0.5em;
    border-radius: var(--r-full);
    background: var(--warn);
  }
  .boot-status-banner__summary {
    flex: 1 1 16rem;
    min-width: 0;
    margin: 0;
    overflow-wrap: anywhere;
  }
  .boot-status-banner__title { font-weight: 600; }
  .boot-status-banner__text { color: var(--fg); }
  .boot-status-banner__toggle {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 8px;
    border: 1px solid color-mix(in oklab, var(--warn) 55%, var(--line));
    border-radius: var(--r-s);
    background: var(--bg-raised);
    color: var(--fg-strong);
    font: 500 var(--fs-s)/1.5 var(--font-text);
    cursor: pointer;
    transition: background-color 0.15s ease, border-color 0.15s ease;
  }
  .boot-status-banner__toggle:hover {
    background: color-mix(in oklab, var(--bg-raised) 86%, var(--warn));
    border-color: var(--warn);
  }
  .boot-status-banner__toggle:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
  .boot-status-banner__chevron { flex: none; width: 12px; height: 12px; transition: transform 0.15s ease; }
  .boot-status-banner__toggle[aria-expanded="true"] .boot-status-banner__chevron { transform: rotate(180deg); }
  .boot-status-banner__details {
    border-top: 1px solid color-mix(in oklab, var(--warn) 36%, var(--line));
  }
  .boot-status-banner__details[hidden] { display: none; }
  .boot-status-banner__inner {
    box-sizing: border-box;
    width: 100%;
    max-width: 1600px;
    margin: 0 auto;
    padding: 8px 14px 10px;
  }
  .boot-status-banner__empty { margin: 0; padding: 4px 0; color: var(--fg-muted); font-size: var(--fs-s); }
  .boot-status-banner__list {
    display: grid;
    gap: 8px;
    max-height: min(40vh, 22rem);
    margin: 0;
    padding: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    list-style: none;
  }
  .boot-status-banner__item {
    box-sizing: border-box;
    padding: 8px 10px;
    border: 1px solid var(--line);
    border-radius: var(--r-m);
    background: var(--bg-raised);
    color: var(--fg-strong);
    font-size: var(--fs-s);
    line-height: 1.55;
  }
  .boot-status-banner__item-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 8px;
  }
  .boot-status-banner__status-dot {
    flex: none;
    width: 6px;
    height: 6px;
    border-radius: var(--r-full);
    background: var(--info);
  }
  .boot-status-banner__status-dot--ok { background: var(--ok); }
  .boot-status-banner__status-dot--degraded { background: var(--warn); }
  .boot-status-banner__status-dot--skipped { background: var(--info); }
  .boot-status-banner__name { font-size: var(--fs-m); font-weight: 600; }
  .boot-status-banner__tier {
    padding: 0 4px;
    border: 1px solid var(--line-strong);
    border-radius: var(--r-xs);
    color: var(--fg-muted);
    font-size: var(--fs-xs);
    line-height: 1.5;
    white-space: nowrap;
  }
  .boot-status-banner__state { color: var(--fg-muted); }
  .boot-status-banner__code { color: var(--fg-muted); font-family: var(--font-mono); font-size: var(--fs-xs); }
  .boot-status-banner__line { margin: 4px 0 0; color: var(--fg); overflow-wrap: anywhere; }
  .boot-status-banner__line--path { color: var(--fg-muted); }
  .boot-status-banner__key { color: var(--fg-strong); font-weight: 600; }
  @media (max-width: 480px) {
    .boot-status-banner__bar { gap: 6px 8px; padding: 8px 10px; }
    .boot-status-banner__inner { padding: 8px 10px 10px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .boot-status-banner__toggle, .boot-status-banner__chevron { transition: none; }
  }
`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

/** Keep only the fields the banner can safely render; malformed entries are dropped individually. */
function readSubsystem(entry: unknown): BootSubsystem | null {
  if (!isRecord(entry)) return null;
  if (typeof entry.id !== 'string' || entry.id.length === 0) return null;
  if (entry.status !== 'ok' && entry.status !== 'degraded' && entry.status !== 'skipped') return null;

  const updatedAt = finiteNumber(entry.updatedAt);
  const errorCode = optionalText(entry.errorCode);
  const message = optionalText(entry.message);
  const recoveryHint = optionalText(entry.recoveryHint);
  const affectedPath = optionalText(entry.affectedPath);
  return {
    id: entry.id,
    tier: finiteNumber(entry.tier) ?? 2,
    status: entry.status,
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(message === undefined ? {} : { message }),
    ...(recoveryHint === undefined ? {} : { recoveryHint }),
    ...(affectedPath === undefined ? {} : { affectedPath }),
  };
}

function normalizeBootStatus(payload: unknown): BootStatus | null {
  if (!isRecord(payload)) return null;
  if (payload.mode !== 'normal' && payload.mode !== 'safe') return null;

  const subsystems = Array.isArray(payload.subsystems)
    ? payload.subsystems.map(readSubsystem).filter((item): item is BootSubsystem => item !== null)
    : [];
  const reportedDegraded = finiteNumber(payload.degradedCount);
  const generatedAt = finiteNumber(payload.generatedAt);
  const countedDegraded = subsystems.filter((item) => item.status === 'degraded').length;

  return {
    mode: payload.mode,
    degradedCount: Math.max(0, reportedDegraded ?? countedDegraded),
    subsystems,
    ...(generatedAt === undefined ? {} : { generatedAt }),
  };
}

function labelFor(id: string): string {
  return SUBSYSTEM_LABELS[id] ?? id;
}

function statusLabel(status: SubsystemStatus): string {
  return STATUS_LABELS[status];
}

function tierLabel(tier: number): string {
  return TIER_LABELS[tier] ?? `Tier ${tier}`;
}

interface BannerView {
  isSafeMode: boolean;
  title: string;
  text: string;
  toggleLabel: string;
  listed: BootSubsystem[];
  emptyText: string;
}

/** Decide what the banner says; returns null when there is nothing to report. */
function bannerView(status: BootStatus, expanded: boolean): BannerView | null {
  const isSafeMode = status.mode === 'safe';
  const degraded = status.subsystems.filter((item) => item.status === 'degraded');
  if (!isSafeMode && degraded.length === 0 && status.degradedCount === 0) return null;

  if (isSafeMode) {
    // Safe mode explains the whole boot state, so every reported subsystem is listed by tier.
    return {
      isSafeMode: true,
      title: '当前以安全模式运行：',
      text: '已跳过插件与启动恢复，历史数据未改动。',
      toggleLabel: expanded ? '收起子系统状态' : '查看子系统状态',
      listed: [...status.subsystems].sort((a, b) => a.tier - b.tier),
      emptyText: '暂无子系统状态数据。',
    };
  }

  const names = Array.from(new Set(degraded.map((item) => labelFor(item.id))));
  const total = Math.max(status.degradedCount, degraded.length);
  const summary = names.length
    ? `受影响子系统：${names.join('、')}。其余功能可正常使用。`
    : `已检测到 ${total} 项子系统降级，后端未返回具体子系统信息。`;
  return {
    isSafeMode: false,
    title: '部分功能已降级',
    text: `：${summary}`,
    toggleLabel: expanded ? '收起降级详情' : '查看降级详情',
    listed: degraded,
    emptyText: '后端未返回具体降级子系统信息，请查看服务日志。',
  };
}

function DetailLine({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <p className={mono ? 'boot-status-banner__line boot-status-banner__line--path' : 'boot-status-banner__line'}>
      <span className="boot-status-banner__key">{label}：</span>
      {mono ? <code className="boot-status-banner__code">{value}</code> : value}
    </p>
  );
}

function SubsystemRow({ item }: { item: BootSubsystem }) {
  return (
    <li className="boot-status-banner__item">
      <div className="boot-status-banner__item-head">
        <span
          aria-hidden="true"
          className={`boot-status-banner__status-dot boot-status-banner__status-dot--${item.status}`}
        />
        <span className="boot-status-banner__name">{labelFor(item.id)}</span>
        <span className="boot-status-banner__tier">{tierLabel(item.tier)}</span>
        <span className="boot-status-banner__state">{statusLabel(item.status)}</span>
        {item.errorCode ? <code className="boot-status-banner__code">错误码：{item.errorCode}</code> : null}
      </div>
      {item.message ? <DetailLine label="原因" value={item.message} /> : null}
      {item.recoveryHint ? <DetailLine label="恢复建议" value={item.recoveryHint} /> : null}
      {item.affectedPath ? <DetailLine label="受影响路径" value={item.affectedPath} mono /> : null}
    </li>
  );
}

function SubsystemList({ items, emptyText }: { items: BootSubsystem[]; emptyText: string }) {
  if (items.length === 0) return <p className="boot-status-banner__empty">{emptyText}</p>;
  return (
    <ul className="boot-status-banner__list">
      {items.map((item) => (
        <SubsystemRow key={item.id} item={item} />
      ))}
    </ul>
  );
}

export function BootStatusBanner() {
  const [status, setStatus] = useState<BootStatus | null>(null);
  const [expanded, setExpanded] = useState(false);
  const detailsId = `boot-status-details-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      if (typeof fetch !== 'function') return;
      try {
        const response = await fetch('/api/boot/status', {
          method: 'GET',
          signal: controller.signal,
          headers: { Accept: 'application/json' },
          credentials: 'same-origin',
          cache: 'no-store',
        });
        if (!response.ok) return;
        const payload: unknown = await response.json();
        if (controller.signal.aborted) return;
        const next = normalizeBootStatus(payload);
        if (next) setStatus(next);
      } catch {
        // Boot status is advisory: failures, non-200 responses and malformed JSON never affect the page.
      }
    };
    void load();
    return () => controller.abort();
  }, []);

  if (!status) return null;
  const view = bannerView(status, expanded);
  if (!view) return null;

  return (
    <section
      data-testid="boot-status-banner"
      aria-label={view.isSafeMode ? '安全模式启动状态' : '启动降级状态'}
      className="boot-status-banner"
    >
      <style>{BOOT_STATUS_STYLES}</style>
      <div className="boot-status-banner__bar">
        <span aria-hidden="true" className="boot-status-banner__dot" />
        <output className="boot-status-banner__summary">
          <span className="boot-status-banner__title">{view.title}</span>
          <span className="boot-status-banner__text">{view.text}</span>
        </output>
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setExpanded((value) => !value)}
          className="boot-status-banner__toggle"
        >
          {view.toggleLabel}
          <svg
            aria-hidden="true"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            className="boot-status-banner__chevron"
          >
            <path d="M2.5 4.5 6 8l3.5-3.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </div>
      <div id={detailsId} hidden={!expanded} className="boot-status-banner__details">
        <div className="boot-status-banner__inner">
          <SubsystemList items={view.listed} emptyText={view.emptyText} />
        </div>
      </div>
    </section>
  );
}
