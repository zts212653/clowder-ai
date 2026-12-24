import { AlertTriangle, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api, type Locale } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  HOUR_STEPS,
  MINUTE_STEPS,
  defaultVisualRule,
  formatPreviewRunTime,
  getMonthDaySkipHint,
  getTimezoneOptions,
  getWeekdayShortLabel,
  humanizeCron,
  isWeekdaysSelection,
  parseVisualCron,
  serializeVisualCron,
  type ScheduleFrequency,
  type VisualRule,
} from "../../lib/scheduleCron";
import { SelectField } from "../../ui/SelectField";
import { resolvePropSyncValue, type TimeGateState } from "./scheduleEditorGuards";

export interface ScheduleTimeEditorProps {
  scheduleId: string;
  cronExpr: string;
  timezone: string;
  onCommitTime: (originScheduleId: string, next: { cronExpr?: string; timezone?: string }) => void;
  onTimeGateChange: (gate: TimeGateState) => void;
  onRegisterFocusError: (fn: (() => void) | null) => void;
}

const HOUR_OPTIONS = Array.from({ length: 24 }, (_, i) => ({
  value: String(i),
  label: String(i).padStart(2, "0"),
}));
const MINUTE_OPTIONS = Array.from({ length: 60 }, (_, i) => ({
  value: String(i),
  label: String(i).padStart(2, "0"),
}));
const MONTH_DAY_OPTIONS = Array.from({ length: 31 }, (_, i) => ({
  value: String(i + 1),
  label: String(i + 1),
}));
const MINUTE_STEP_OPTIONS = MINUTE_STEPS.map((n) => ({ value: String(n), label: String(n) }));
const HOUR_STEP_OPTIONS = HOUR_STEPS.map((n) => ({ value: String(n), label: String(n) }));
const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

type PreviewState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ok"; timezone: string; nextRuns: string[] }
  | { status: "error"; message: string; isValidation: boolean; retryable: boolean };

function mapPreviewError(
  err: unknown,
  L: (zh: string, en: string) => string,
): { message: string; target: "cron" | "tz" | "network" } {
  if (err instanceof ApiError && err.status === 400) {
    switch (err.code) {
      case "timezone_empty":
        return {
          message: L("时区不能为空，请输入标准 IANA 时区名称", "Timezone cannot be empty — enter an IANA name"),
          target: "tz",
        };
      case "timezone_invalid":
        return {
          message: L("无效的时区名称，请使用标准 IANA 时区（如 Asia/Shanghai、UTC）", "Invalid timezone — use an IANA name (e.g. Asia/Shanghai, UTC)"),
          target: "tz",
        };
      case "no_next_run":
        return {
          message: L("未来 5 年内没有可触发的时间，请检查日期组合", "No matching run within the next 5 years — check the date combination"),
          target: "cron",
        };
      case "cron_invalid":
        return {
          message: L("Cron 表达式无效，请检查字段范围", "Invalid Cron expression — check field ranges"),
          target: "cron",
        };
      default:
        return {
          message: err.message || L("Cron 或时区校验失败", "Cron or timezone validation failed"),
          target: "cron",
        };
    }
  }
  return {
    message: err instanceof Error ? err.message : L("预览计算失败", "Preview failed"),
    target: "network",
  };
}

function useScheduleTimePreview(params: {
  scheduleId: string;
  cronExpr: string;
  timezone: string;
  onCommitTime: (originScheduleId: string, next: { cronExpr?: string; timezone?: string }) => void;
  onTimeGateChange: (gate: TimeGateState) => void;
  setLocalCronErr: (msg: string) => void;
  setLocalTzErr: (msg: string) => void;
}) {
  const { scheduleId, cronExpr, timezone, onCommitTime, onTimeGateChange, setLocalCronErr, setLocalTzErr } = params;
  const { L } = useI18n();
  const [preview, setPreview] = useState<PreviewState>({ status: "idle" });
  const previewSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const previewTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  const cancelPreview = useCallback(() => {
    previewSeqRef.current += 1;
    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelPreview();
    };
  }, [cancelPreview]);

  const validateEmpty = useCallback(
    (exprToCheck: string, tzToCheck: string): boolean => {
      if (!tzToCheck.trim()) {
        const msg = L("时区不能为空，请输入标准 IANA 时区名称", "Timezone cannot be empty — enter an IANA name");
        setLocalTzErr(msg);
        onTimeGateChange({ error: msg, pending: false });
        setPreview({ status: "error", message: msg, isValidation: true, retryable: false });
        return false;
      }
      if (!exprToCheck.trim()) {
        const msg = L("Cron 表达式不能为空", "Cron expression cannot be empty");
        setLocalCronErr(msg);
        onTimeGateChange({ error: msg, pending: false });
        setPreview({ status: "error", message: msg, isValidation: true, retryable: false });
        return false;
      }
      return true;
    },
    [L, onTimeGateChange, setLocalCronErr, setLocalTzErr],
  );

  const runPreview = useCallback(
    async (exprToCheck: string, tzToCheck: string, commitIfValid: boolean) => {
      cancelPreview();
      if (!validateEmpty(exprToCheck, tzToCheck)) return;
      const trimmedCron = exprToCheck.trim();
      const trimmedTz = tzToCheck.trim();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = previewSeqRef.current;

      setPreview({ status: "loading" });
      try {
        const res = await api.previewSchedule(
          { cronExpr: trimmedCron, timezone: trimmedTz },
          { signal: controller.signal },
        );
        if (!mountedRef.current || controller.signal.aborted || seq !== previewSeqRef.current) return;
        setLocalCronErr("");
        setLocalTzErr("");
        onTimeGateChange({ error: "", pending: false });
        setPreview({ status: "ok", timezone: res.timezone, nextRuns: res.nextRuns });
        if (commitIfValid) {
          const patch: { cronExpr?: string; timezone?: string } = {};
          if (trimmedCron !== cronExpr.trim()) patch.cronExpr = trimmedCron;
          if (res.timezone !== timezone.trim()) patch.timezone = res.timezone;
          if (patch.cronExpr !== undefined || patch.timezone !== undefined) {
            onCommitTime(scheduleId, patch);
          }
        }
      } catch (e) {
        if (!mountedRef.current || controller.signal.aborted || seq !== previewSeqRef.current) return;
        const mapped = mapPreviewError(e, L);
        if (mapped.target === "tz") {
          setLocalTzErr(mapped.message);
          setLocalCronErr("");
          onTimeGateChange({ error: mapped.message, pending: false });
        } else if (mapped.target === "cron") {
          setLocalCronErr(mapped.message);
          setLocalTzErr("");
          onTimeGateChange({ error: mapped.message, pending: false });
        } else {
          onTimeGateChange({ error: "", pending: true });
        }
        setPreview({
          status: "error",
          message: mapped.message,
          isValidation: mapped.target !== "network",
          retryable: mapped.target === "network",
        });
      }
    },
    [L, cancelPreview, cronExpr, timezone, scheduleId, onCommitTime, onTimeGateChange, setLocalCronErr, setLocalTzErr, validateEmpty],
  );

  const scheduleTextPreview = useCallback(
    (nextCron: string, nextTz: string) => {
      cancelPreview();
      if (!validateEmpty(nextCron, nextTz)) return;
      onTimeGateChange({ error: "", pending: true });
      previewTimerRef.current = window.setTimeout(() => {
        previewTimerRef.current = null;
        void runPreview(nextCron, nextTz, true);
      }, 300);
    },
    [cancelPreview, onTimeGateChange, runPreview, validateEmpty],
  );

  return { preview, cancelPreview, runPreview, scheduleTextPreview };
}

function TimePairSelect({
  hour,
  minute,
  onChange,
}: {
  hour: number;
  minute: number;
  onChange: (nextHour: number, nextMinute: number) => void;
}) {
  const { L } = useI18n();
  return (
    <span className="tp-time-pair" aria-label={L("触发时间", "Trigger time")}>
      <SelectField variant="inset" ariaLabel={L("小时", "Hour")} value={String(hour)} options={HOUR_OPTIONS} onChange={(v) => onChange(Number(v), minute)} />
      <span className="tp-time-colon">:</span>
      <SelectField variant="inset" ariaLabel={L("分钟", "Minute")} value={String(minute)} options={MINUTE_OPTIONS} onChange={(v) => onChange(hour, Number(v))} />
    </span>
  );
}

function InlineNotice({ tone, message }: { tone: "amber" | "error"; message: string }) {
  return (
    <div className={`tp-notice is-${tone}`} role={tone === "error" ? "alert" : undefined}>
      <span className="tp-notice-msg">
        <AlertTriangle size={12} />
        <span>{message}</span>
      </span>
    </div>
  );
}

function FrequencyRow({
  cronExpr,
  isComplex,
  activeFreq,
  advancedOpen,
  resolvedLocale,
  onSelectFreq,
  onToggleAdvanced,
}: {
  cronExpr: string;
  isComplex: boolean;
  activeFreq: ScheduleFrequency;
  advancedOpen: boolean;
  resolvedLocale: Locale;
  onSelectFreq: (freq: ScheduleFrequency) => void;
  onToggleAdvanced: () => void;
}) {
  const { L } = useI18n();
  const freqTabs: { id: ScheduleFrequency; label: string }[] = [
    { id: "minute", label: L("每分钟", "Min") },
    { id: "hour", label: L("每小时", "Hour") },
    { id: "daily", label: L("每天", "Daily") },
    { id: "weekly", label: L("每周", "Weekly") },
    { id: "monthly", label: L("每月", "Monthly") },
  ];
  return (
    <div className="sched-inset-row">
      <span className="sched-inset-label">
        {L("执行周期", "Frequency")}
        <span className="sched-inset-hint">{humanizeCron(cronExpr, resolvedLocale)}</span>
      </span>
      <div className="sched-inset-ctrl">
        <div className="seg seg-sm tp-freq-seg" role="group" aria-label={L("执行周期", "Frequency")}>
          {freqTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`seg-btn${!isComplex && activeFreq === tab.id ? " is-active" : ""}`}
              onClick={() => onSelectFreq(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <button type="button" className="sched-link" onClick={onToggleAdvanced}>
          {advancedOpen ? L("收起高级", "Hide Cron") : L("高级 Cron", "Advanced")}
        </button>
      </div>
    </div>
  );
}

function TriggerTimeRow({
  activeRule,
  resolvedLocale,
  onApplyRule,
}: {
  activeRule: VisualRule;
  resolvedLocale: Locale;
  onApplyRule: (next: VisualRule) => void;
}) {
  const { L } = useI18n();
  const monthSkipHint =
    activeRule.freq === "monthly" ? getMonthDaySkipHint(activeRule.dayOfMonth, resolvedLocale) : "";
  const handleToggleDay = (day: number) => {
    const exists = activeRule.days.includes(day);
    if (exists && activeRule.days.length <= 1) return;
    const nextDays = exists ? activeRule.days.filter((d) => d !== day) : [...activeRule.days, day].sort((a, b) => a - b);
    onApplyRule({ ...activeRule, freq: "weekly", days: nextDays });
  };

  return (
    <>
      <div className="sched-inset-div" />
      <div className="sched-inset-row">
        <span className="sched-inset-label">{L("触发时间", "Trigger Time")}</span>
        <div className="sched-inset-ctrl">
          {activeRule.freq === "minute" && (
            <span className="tp-inline">
              <span className="tp-unit">{L("每", "Every")}</span>
              <SelectField variant="inset" ariaLabel={L("分钟间隔", "Minute interval")} value={String(activeRule.minuteStep)} options={MINUTE_STEP_OPTIONS} onChange={(v) => onApplyRule({ ...activeRule, minuteStep: Number(v) })} />
              <span className="tp-unit">{L("分钟执行一次", "min")}</span>
            </span>
          )}
          {activeRule.freq === "hour" && (
            <span className="tp-inline">
              <span className="tp-unit">{L("每", "Every")}</span>
              <SelectField variant="inset" ariaLabel={L("小时间隔", "Hour interval")} value={String(activeRule.hourStep)} options={HOUR_STEP_OPTIONS} onChange={(v) => onApplyRule({ ...activeRule, hourStep: Number(v) })} />
              <span className="tp-unit">{L("小时，第", "h, at :")}</span>
              <SelectField variant="inset" ariaLabel={L("触发分钟", "Trigger minute")} value={String(activeRule.hourMinute)} options={MINUTE_OPTIONS} onChange={(v) => onApplyRule({ ...activeRule, hourMinute: Number(v) })} />
              <span className="tp-unit">{L("分", "min")}</span>
            </span>
          )}
          {activeRule.freq === "daily" && (
            <TimePairSelect hour={activeRule.hour} minute={activeRule.minute} onChange={(h, m) => onApplyRule({ ...activeRule, hour: h, minute: m })} />
          )}
          {activeRule.freq === "weekly" && (
            <span className="tp-inline tp-weekly-ctrl">
              <span className="tp-weekdays" role="group" aria-label={L("选择星期", "Select weekdays")}>
                {WEEKDAY_ORDER.map((day) => {
                  const on = activeRule.days.includes(day);
                  return (
                    <button key={day} type="button" className={`tp-day-btn${on ? " is-on" : ""}`} aria-pressed={on} onClick={() => handleToggleDay(day)}>
                      {getWeekdayShortLabel(day, resolvedLocale)}
                    </button>
                  );
                })}
                <button type="button" className={`tp-quick-btn${isWeekdaysSelection(activeRule.days) ? " is-on" : ""}`} onClick={() => onApplyRule({ ...activeRule, freq: "weekly", days: [1, 2, 3, 4, 5] })}>
                  {L("工作日", "Weekdays")}
                </button>
              </span>
              <TimePairSelect hour={activeRule.hour} minute={activeRule.minute} onChange={(h, m) => onApplyRule({ ...activeRule, hour: h, minute: m })} />
            </span>
          )}
          {activeRule.freq === "monthly" && (
            <span className="tp-inline">
              <span className="tp-unit">{L("每月", "Day")}</span>
              <SelectField variant="inset" ariaLabel={L("每月日期", "Day of month")} value={String(activeRule.dayOfMonth)} options={MONTH_DAY_OPTIONS} onChange={(v) => onApplyRule({ ...activeRule, dayOfMonth: Number(v) })} />
              <span className="tp-unit">{L("日", "")}</span>
              <TimePairSelect hour={activeRule.hour} minute={activeRule.minute} onChange={(h, m) => onApplyRule({ ...activeRule, hour: h, minute: m })} />
            </span>
          )}
        </div>
      </div>
      {monthSkipHint && <InlineNotice tone="amber" message={monthSkipHint} />}
    </>
  );
}

function PreviewFooter({
  preview,
  hasVisibleTimeErr,
  resolvedLocale,
  onRetry,
}: {
  preview: PreviewState;
  hasVisibleTimeErr: boolean;
  resolvedLocale: Locale;
  onRetry: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="tp-preview-strip">
      <span className="tp-preview-label">
        <span>{L("预计执行时间", "Next Runs")}</span>
        <span className="tp-preview-note">{L("休眠、暂停或条件未命中时跳过", "Skipped if asleep, paused, or check fails")}</span>
      </span>
      {preview.status === "loading" && <span className="tp-preview-note">{L("计算中…", "Calculating…")}</span>}
      {preview.status === "ok" && (
        <span className="tp-preview-times">
          {preview.nextRuns.map((iso, i) => (
            <span key={iso} className="tp-preview-item">
              {i > 0 && <span className="tp-preview-sep">·</span>}
              <span>{formatPreviewRunTime(iso, preview.timezone, resolvedLocale)}</span>
            </span>
          ))}
        </span>
      )}
      {preview.status === "error" && (
        <span className="tp-preview-err">
          <span>{hasVisibleTimeErr ? L("请先修正上方时间设置", "Fix the time error above") : preview.message}</span>
          {preview.retryable && (
            <button type="button" className="sched-link" onClick={onRetry}>
              <RotateCcw size={11} />
              <span>{L("重试", "Retry")}</span>
            </button>
          )}
        </span>
      )}
    </div>
  );
}

function TimezoneSection({
  timezone,
  tzOptions,
  manualTzOpen,
  rawTz,
  localTzErr,
  tzInputRef,
  onToggleManual,
  onSelectTz,
  onChangeManual,
  onBlurManual,
}: {
  timezone: string;
  tzOptions: ReturnType<typeof getTimezoneOptions>;
  manualTzOpen: boolean;
  rawTz: string;
  localTzErr: string;
  tzInputRef: React.RefObject<HTMLInputElement | null>;
  onToggleManual: () => void;
  onSelectTz: (nextTz: string) => void;
  onChangeManual: (val: string) => void;
  onBlurManual: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="sched-inset-div" />
      <div className="sched-inset-row">
        <span className="sched-inset-label">{L("时区", "Timezone")}</span>
        <div className="sched-inset-ctrl">
          {!manualTzOpen ? (
            <SelectField
              variant="inset"
              searchable
              ariaLabel={L("时区", "Timezone")}
              searchPlaceholder={L("搜索 IANA 时区…", "Search IANA timezone…")}
              value={timezone}
              options={tzOptions}
              maxWidth={260}
              onChange={onSelectTz}
            />
          ) : (
            <input
              ref={tzInputRef}
              className={`sched-inset-input is-mono tp-tz-input${localTzErr ? " is-error" : ""}`}
              value={rawTz}
              placeholder="Asia/Shanghai"
              aria-label={L("手动输入 IANA 时区", "Manual IANA timezone")}
              aria-invalid={Boolean(localTzErr)}
              onChange={(e) => onChangeManual(e.target.value)}
              onBlur={onBlurManual}
            />
          )}
          <button type="button" className="sched-link" onClick={onToggleManual}>
            {manualTzOpen ? L("从列表选择", "Choose from list") : L("手动输入", "Manual IANA")}
          </button>
        </div>
      </div>
      {localTzErr && <InlineNotice tone="error" message={localTzErr} />}
    </>
  );
}

function ReplaceConfirmNotice({
  cronExpr,
  onCancel,
  onConfirm,
}: {
  cronExpr: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="tp-notice is-confirm" role="alert">
      <span className="tp-notice-msg">
        <span>{L("当前为自定义规则", "Current custom rule")}</span>
        <code className="tp-notice-code">{cronExpr}</code>
        <span>{L("，切换将替换为简单规则。", "— switching will replace it with a simple rule.")}</span>
      </span>
      <span className="tp-notice-actions">
        <button type="button" className="btn btn-sm" onClick={onCancel}>{L("取消", "Cancel")}</button>
        <button type="button" className="btn primary btn-sm" onClick={onConfirm}>
          {L("使用简单规则替换", "Replace with simple rule")}
        </button>
      </span>
    </div>
  );
}

export function ScheduleTimeEditor({
  scheduleId,
  cronExpr,
  timezone,
  onCommitTime,
  onTimeGateChange,
  onRegisterFocusError,
}: ScheduleTimeEditorProps) {
  const { L, resolvedLocale } = useI18n();
  const parsedRule = useMemo(() => parseVisualCron(cronExpr), [cronExpr]);
  const isComplex = parsedRule === null;
  const activeRule: VisualRule = parsedRule ?? defaultVisualRule();

  const [advancedOpen, setAdvancedOpen] = useState(isComplex);
  const [manualTzOpen, setManualTzOpen] = useState(false);
  const [rawCron, setRawCron] = useState(cronExpr);
  const [rawTz, setRawTz] = useState(timezone);
  const [pendingReplaceFreq, setPendingReplaceFreq] = useState<ScheduleFrequency | null>(null);
  const [localCronErr, setLocalCronErr] = useState("");
  const [localTzErr, setLocalTzErr] = useState("");

  const cronInputRef = useRef<HTMLInputElement | null>(null);
  const tzInputRef = useRef<HTMLInputElement | null>(null);

  const { preview, cancelPreview, runPreview, scheduleTextPreview } = useScheduleTimePreview({
    scheduleId,
    cronExpr,
    timezone,
    onCommitTime,
    onTimeGateChange,
    setLocalCronErr,
    setLocalTzErr,
  });

  const prevCronPropRef = useRef(cronExpr);
  useEffect(() => {
    const prev = prevCronPropRef.current;
    prevCronPropRef.current = cronExpr;
    if (prev !== cronExpr) {
      setRawCron((cur) => resolvePropSyncValue(prev, cronExpr, cur, Boolean(localCronErr)));
    }
  }, [cronExpr, localCronErr]);

  const prevTzPropRef = useRef(timezone);
  useEffect(() => {
    const prev = prevTzPropRef.current;
    prevTzPropRef.current = timezone;
    if (prev !== timezone) {
      setRawTz((cur) => resolvePropSyncValue(prev, timezone, cur, Boolean(localTzErr)));
    }
  }, [timezone, localTzErr]);

  useEffect(() => {
    onRegisterFocusError(() => {
      if (localTzErr || (manualTzOpen && rawTz.trim() !== timezone.trim())) {
        setManualTzOpen(true);
        window.requestAnimationFrame(() => tzInputRef.current?.focus());
        return;
      }
      if (
        localCronErr ||
        rawCron.trim() !== cronExpr.trim() ||
        preview.status === "loading" ||
        (preview.status === "error" && preview.isValidation)
      ) {
        setAdvancedOpen(true);
        window.requestAnimationFrame(() => cronInputRef.current?.focus());
      }
    });
    return () => onRegisterFocusError(null);
  }, [localTzErr, localCronErr, manualTzOpen, rawTz, timezone, rawCron, cronExpr, preview, onRegisterFocusError]);

  const rawDirtyRef = useRef(false);
  rawDirtyRef.current = rawCron.trim() !== cronExpr.trim() || rawTz.trim() !== timezone.trim();
  const hasErrRef = useRef(false);
  hasErrRef.current = Boolean(localCronErr || localTzErr);
  const runPreviewRef = useRef(runPreview);
  runPreviewRef.current = runPreview;

  useEffect(() => {
    if (hasErrRef.current || rawDirtyRef.current) return;
    void runPreviewRef.current(cronExpr, timezone, false);
  }, [cronExpr, timezone]);

  const tzOptions = useMemo(() => getTimezoneOptions(timezone, resolvedLocale), [timezone, resolvedLocale]);

  const applyRule = useCallback(
    (next: VisualRule) => {
      const expr = serializeVisualCron(next);
      setRawCron(expr);
      setLocalCronErr("");
      setPendingReplaceFreq(null);
      if (!localTzErr && rawTz.trim() === timezone.trim()) {
        onTimeGateChange({ error: "", pending: false });
      }
      onCommitTime(scheduleId, { cronExpr: expr });
    },
    [localTzErr, rawTz, timezone, scheduleId, onTimeGateChange, onCommitTime],
  );

  return (
    <>
      <FrequencyRow
        cronExpr={cronExpr}
        isComplex={isComplex}
        activeFreq={activeRule.freq}
        advancedOpen={advancedOpen}
        resolvedLocale={resolvedLocale}
        onSelectFreq={(freq) => (isComplex ? setPendingReplaceFreq(freq) : applyRule({ ...activeRule, freq }))}
        onToggleAdvanced={() => setAdvancedOpen((v) => !v)}
      />

      {isComplex && pendingReplaceFreq && (
        <ReplaceConfirmNotice
          cronExpr={cronExpr}
          onCancel={() => setPendingReplaceFreq(null)}
          onConfirm={() => { applyRule({ ...defaultVisualRule(), freq: pendingReplaceFreq }); setAdvancedOpen(false); }}
        />
      )}

      {!isComplex && (
        <TriggerTimeRow activeRule={activeRule} resolvedLocale={resolvedLocale} onApplyRule={applyRule} />
      )}

      {advancedOpen && (
        <>
          <div className="sched-inset-div" />
          <div className="sched-inset-row">
            <span className="sched-inset-label">
              {L("Cron 表达式", "Cron Expression")}
              <span className="sched-inset-hint">{L("分 时 日 月 周", "min hr dom mon dow")}</span>
            </span>
            <div className="sched-inset-ctrl">
              <input
                ref={cronInputRef}
                className={`sched-inset-input is-mono tp-cron-input${localCronErr ? " is-error" : ""}`}
                value={rawCron}
                placeholder="0 3 * * *"
                aria-invalid={Boolean(localCronErr)}
                onChange={(e) => { setRawCron(e.target.value); setPendingReplaceFreq(null); scheduleTextPreview(e.target.value, rawTz); }}
                onBlur={() => { if (rawCron.trim() !== cronExpr.trim() || localCronErr) { cancelPreview(); void runPreview(rawCron, rawTz, true); } }}
              />
            </div>
          </div>
          {localCronErr && <InlineNotice tone="error" message={localCronErr} />}
        </>
      )}

      <TimezoneSection
        timezone={timezone}
        tzOptions={tzOptions}
        manualTzOpen={manualTzOpen}
        rawTz={rawTz}
        localTzErr={localTzErr}
        tzInputRef={tzInputRef}
        onToggleManual={() => {
          const closing = manualTzOpen;
          setManualTzOpen(!closing);
          if (closing && (localTzErr || rawTz.trim() !== timezone.trim())) {
            setRawTz(timezone);
            setLocalTzErr("");
            if (!localCronErr) onTimeGateChange({ error: "", pending: false });
            void runPreview(rawCron, timezone, false);
          }
        }}
        onSelectTz={(nextTz) => {
          setRawTz(nextTz);
          setLocalTzErr("");
          if (!localCronErr) onTimeGateChange({ error: "", pending: false });
          onCommitTime(scheduleId, { timezone: nextTz });
        }}
        onChangeManual={(val) => {
          setRawTz(val);
          scheduleTextPreview(rawCron, val);
        }}
        onBlurManual={() => {
          if (rawTz.trim() !== timezone.trim() || localTzErr) {
            cancelPreview();
            void runPreview(rawCron, rawTz, true);
          }
        }}
      />

      <PreviewFooter
        preview={preview}
        hasVisibleTimeErr={Boolean(localCronErr || localTzErr)}
        resolvedLocale={resolvedLocale}
        onRetry={() => void runPreview(rawCron, rawTz, true)}
      />
    </>
  );
}
