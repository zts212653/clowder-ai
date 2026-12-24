import type { Locale } from "./api/topicsTypes.ts";
import { tr } from "./i18n.ts";

export type ScheduleFrequency = "minute" | "hour" | "daily" | "weekly" | "monthly";

export interface VisualRule {
  freq: ScheduleFrequency;
  minuteStep: number;
  hourStep: number;
  hourMinute: number;
  hour: number;
  minute: number;
  days: number[]; // 0=Sun .. 6=Sat, sorted unique
  dayOfMonth: number; // 1..31
}

export const MINUTE_STEPS = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30] as const;
export const HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12] as const;

export const DEFAULT_TIMEZONE = "Asia/Shanghai";

export const COMMON_TIMEZONES = [
  "Asia/Shanghai",
  "UTC",
  "Asia/Tokyo",
  "Europe/London",
  "America/New_York",
  "America/Los_Angeles",
] as const;

const MINUTE_STEP_SET = new Set<number>(MINUTE_STEPS);
const HOUR_STEP_SET = new Set<number>(HOUR_STEPS);

const DOW_NAME_MAP: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

const DOW_SHORT_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export function getWeekdayShortLabel(day: number, locale?: Locale): string {
  switch (day) {
    case 0:
      return tr("日", "Sun", locale);
    case 1:
      return tr("一", "Mon", locale);
    case 2:
      return tr("二", "Tue", locale);
    case 3:
      return tr("三", "Wed", locale);
    case 4:
      return tr("四", "Thu", locale);
    case 5:
      return tr("五", "Fri", locale);
    case 6:
      return tr("六", "Sat", locale);
    default:
      return "";
  }
}

function getAtPresetLabel(expr: string, locale?: Locale): string | null {
  switch (expr.toLowerCase()) {
    case "@hourly":
      return tr("每小时", "Hourly", locale);
    case "@daily":
    case "@midnight":
      return tr("每天 00:00", "Daily 00:00", locale);
    case "@weekly":
      return tr("每周日 00:00", "Sun 00:00", locale);
    case "@monthly":
      return tr("每月 1 日 00:00", "Monthly on day 1, 00:00", locale);
    case "@yearly":
    case "@annually":
      return tr("每年 1 月 1 日 00:00", "Yearly on Jan 1, 00:00", locale);
    default:
      return null;
  }
}

export function defaultVisualRule(): VisualRule {
  return {
    freq: "daily",
    minuteStep: 15,
    hourStep: 2,
    hourMinute: 0,
    hour: 3,
    minute: 0,
    days: [1],
    dayOfMonth: 15,
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function parseStrictInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) ? n : null;
}

function parseDowToken(token: string): number | null {
  const clean = token.trim().toLowerCase();
  if (!clean) return null;
  if (clean in DOW_NAME_MAP) return DOW_NAME_MAP[clean];
  const n = parseStrictInt(clean);
  if (n === null || n < 0 || n > 7) return null;
  return n === 7 ? 0 : n;
}

function parseDowField(field: string): number[] | null {
  const clean = field.trim().toLowerCase();
  if (!clean || clean === "*") return null;
  const set = new Set<number>();
  for (const part of clean.split(",")) {
    const token = part.trim();
    if (!token) return null;
    if (token.includes("/")) return null;
    if (token.includes("-")) {
      const bounds = token.split("-");
      if (bounds.length !== 2) return null;
      const start = parseDowToken(bounds[0]);
      const endRaw = bounds[1].trim().toLowerCase();
      if (start === null || !endRaw) return null;
      // Preserve 7 as upper bound when written as range like 1-7 or 5-7.
      const endNum = endRaw in DOW_NAME_MAP ? DOW_NAME_MAP[endRaw] : parseStrictInt(endRaw);
      if (endNum === null || endNum < 0 || endNum > 7) return null;
      const rawStart = bounds[0].trim().toLowerCase() in DOW_NAME_MAP
        ? DOW_NAME_MAP[bounds[0].trim().toLowerCase()]
        : parseStrictInt(bounds[0].trim().toLowerCase());
      if (rawStart === null || rawStart > endNum) return null;
      for (let d = rawStart; d <= endNum; d += 1) {
        set.add(d === 7 ? 0 : d);
      }
      continue;
    }
    const val = parseDowToken(token);
    if (val === null) return null;
    set.add(val);
  }
  if (set.size === 0) return null;
  return [...set].sort((a, b) => a - b);
}

/**
 * Parses a standard 5-field cron expression into the visual picker model.
 * Returns null for anything outside the lossless whitelist (including @presets,
 * multi-value hours/minutes, non-divisible steps, month restrictions, or dom+dow OR).
 */
export function parseVisualCron(raw: string): VisualRule | null {
  const s = raw.trim();
  if (!s || s.startsWith("@")) return null;
  const parts = s.split(/\s+/);
  if (parts.length !== 5) return null;
  const [min, hour, dom, mon, dow] = parts;

  // Month restrictions stay in advanced mode to prevent lossy mapping.
  if (mon !== "*") return null;

  // Standard Vixie cron uses OR when both dom and dow are restricted.
  if (dom !== "*" && dow !== "*") return null;

  // Every N minutes: * * * * * or */N * * * *
  if (hour === "*" && dom === "*" && dow === "*") {
    if (min === "*") {
      return { ...defaultVisualRule(), freq: "minute", minuteStep: 1 };
    }
    if (min.startsWith("*/")) {
      const step = parseStrictInt(min.slice(2));
      if (step !== null && MINUTE_STEP_SET.has(step)) {
        return { ...defaultVisualRule(), freq: "minute", minuteStep: step };
      }
      return null;
    }
  }

  // Every N hours at :MM: MM * * * * or MM */N * * *
  const minVal = parseStrictInt(min);
  if (minVal === null || minVal < 0 || minVal > 59) return null;

  if (dom === "*" && dow === "*") {
    if (hour === "*") {
      return { ...defaultVisualRule(), freq: "hour", hourStep: 1, hourMinute: minVal };
    }
    if (hour.startsWith("*/")) {
      const step = parseStrictInt(hour.slice(2));
      if (step !== null && HOUR_STEP_SET.has(step)) {
        return { ...defaultVisualRule(), freq: "hour", hourStep: step, hourMinute: minVal };
      }
    }
  }

  const hourVal = parseStrictInt(hour);
  if (hourVal === null || hourVal < 0 || hourVal > 23) return null;

  // Daily: MM HH * * *
  if (dom === "*" && dow === "*") {
    return { ...defaultVisualRule(), freq: "daily", hour: hourVal, minute: minVal };
  }

  // Weekly: MM HH * * DOW (keeps all 7 days as weekly instead of collapsing to daily)
  if (dom === "*" && dow !== "*") {
    const days = parseDowField(dow);
    if (!days) return null;
    return { ...defaultVisualRule(), freq: "weekly", hour: hourVal, minute: minVal, days };
  }

  // Monthly: MM HH D * *
  if (dom !== "*" && dow === "*") {
    const day = parseStrictInt(dom);
    if (day === null || day < 1 || day > 31) return null;
    return { ...defaultVisualRule(), freq: "monthly", hour: hourVal, minute: minVal, dayOfMonth: day };
  }

  return null;
}

/**
 * Serializes a VisualRule into a canonical 5-field cron expression.
 * Call this only when the user actually edits visual controls (lossless echo contract).
 */
export function serializeVisualCron(rule: VisualRule): string {
  switch (rule.freq) {
    case "minute": {
      const step = MINUTE_STEP_SET.has(rule.minuteStep) ? rule.minuteStep : 15;
      return step === 1 ? "* * * * *" : `*/${step} * * * *`;
    }
    case "hour": {
      const step = HOUR_STEP_SET.has(rule.hourStep) ? rule.hourStep : 1;
      const m = Math.max(0, Math.min(59, Math.floor(rule.hourMinute)));
      return `${m} ${step === 1 ? "*" : `*/${step}`} * * *`;
    }
    case "daily": {
      const h = Math.max(0, Math.min(23, Math.floor(rule.hour)));
      const m = Math.max(0, Math.min(59, Math.floor(rule.minute)));
      return `${m} ${h} * * *`;
    }
    case "weekly": {
      const h = Math.max(0, Math.min(23, Math.floor(rule.hour)));
      const m = Math.max(0, Math.min(59, Math.floor(rule.minute)));
      const normalized = [...new Set(rule.days.map((d) => (d === 7 ? 0 : d)).filter((d) => d >= 0 && d <= 6))].sort(
        (a, b) => a - b,
      );
      const safeDays = normalized.length > 0 ? normalized : [1];
      const dayExpr =
        safeDays.join(",") === "1,2,3,4,5"
          ? "1-5"
          : safeDays.join(",") === "0,1,2,3,4,5,6"
            ? "0-6"
            : safeDays.join(",");
      return `${m} ${h} * * ${dayExpr}`;
    }
    case "monthly": {
      const h = Math.max(0, Math.min(23, Math.floor(rule.hour)));
      const m = Math.max(0, Math.min(59, Math.floor(rule.minute)));
      const dom = Math.max(1, Math.min(31, Math.floor(rule.dayOfMonth)));
      return `${m} ${h} ${dom} * *`;
    }
  }
}

export function isWeekdaysSelection(days: readonly number[]): boolean {
  if (days.length !== 5) return false;
  const sorted = [...days].sort((a, b) => a - b);
  return sorted.join(",") === "1,2,3,4,5";
}

function formatWeekdaysLabel(days: readonly number[], locale?: Locale): string {
  const sorted = [...new Set(days)].sort((a, b) => a - b);
  const key = sorted.join(",");
  if (key === "1,2,3,4,5") return tr("工作日", "Weekdays", locale);
  if (key === "0,6") return tr("周末", "Weekends", locale);
  if (key === "0,1,2,3,4,5,6") return tr("每周 7 天", "Weekly (all 7 days)", locale);
  if (sorted.length === 1) {
    const d = sorted[0];
    return locale === "en"
      ? DOW_SHORT_EN[d]
      : tr(`每周${getWeekdayShortLabel(d, "zh-CN")}`, DOW_SHORT_EN[d], locale);
  }
  // Display Mon..Sun order when listing multiple days
  const ordered = [...sorted].sort((a, b) => (a === 0 ? 7 : a) - (b === 0 ? 7 : b));
  if (locale === "en") {
    return ordered.map((d) => DOW_SHORT_EN[d]).join(", ");
  }
  return tr(
    `周${ordered.map((d) => getWeekdayShortLabel(d, "zh-CN")).join("、")}`,
    ordered.map((d) => DOW_SHORT_EN[d]).join(", "),
    locale,
  );
}

export function humanizeCron(expr: string, locale?: Locale): string {
  const s = expr.trim();
  if (!s) return tr("未设置周期", "Not set", locale);
  const presetLabel = getAtPresetLabel(s, locale);
  if (presetLabel) return presetLabel;

  const rule = parseVisualCron(s);
  if (!rule) return tr("自定义周期", "Custom schedule", locale);

  const hm = `${pad2(rule.hour)}:${pad2(rule.minute)}`;
  switch (rule.freq) {
    case "minute":
      return rule.minuteStep === 1
        ? tr("每分钟", "Every minute", locale)
        : tr(`每 ${rule.minuteStep} 分钟`, `Every ${rule.minuteStep}m`, locale);
    case "hour":
      if (rule.hourMinute === 0) {
        return rule.hourStep === 1
          ? tr("每小时", "Hourly", locale)
          : tr(`每 ${rule.hourStep} 小时`, `Every ${rule.hourStep}h`, locale);
      }
      return rule.hourStep === 1
        ? tr(`每小时 :${pad2(rule.hourMinute)}`, `Hourly :${pad2(rule.hourMinute)}`, locale)
        : tr(
            `每 ${rule.hourStep} 小时 :${pad2(rule.hourMinute)}`,
            `Every ${rule.hourStep}h :${pad2(rule.hourMinute)}`,
            locale,
          );
    case "daily":
      return tr(`每天 ${hm}`, `Daily ${hm}`, locale);
    case "weekly":
      return `${formatWeekdaysLabel(rule.days, locale)} ${hm}`;
    case "monthly":
      return tr(
        `每月 ${rule.dayOfMonth} 日 ${hm}`,
        `Monthly on day ${rule.dayOfMonth}, ${hm}`,
        locale,
      );
  }
}

export function detectLocalTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone?.trim();
    return tz || DEFAULT_TIMEZONE;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

let cachedSupportedTimezones: string[] | null = null;

function getSupportedTimezones(): string[] {
  if (cachedSupportedTimezones) return cachedSupportedTimezones;
  try {
    const fn = (Intl as typeof Intl & { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
    if (typeof fn === "function") {
      const list = fn("timeZone");
      if (Array.isArray(list) && list.length > 0) {
        cachedSupportedTimezones = list;
        return list;
      }
    }
  } catch {
    // Fallback to common list when environment lacks Intl.supportedValuesOf
  }
  cachedSupportedTimezones = [...COMMON_TIMEZONES];
  return cachedSupportedTimezones;
}

function getCommonTimezoneLabel(tz: string, locale?: Locale): string {
  switch (tz) {
    case "Asia/Shanghai":
      return tr("上海 · Asia/Shanghai", "Shanghai · Asia/Shanghai", locale);
    case "UTC":
      return tr("协调世界时 · UTC", "UTC", locale);
    case "Asia/Tokyo":
      return tr("东京 · Asia/Tokyo", "Tokyo · Asia/Tokyo", locale);
    case "Europe/London":
      return tr("伦敦 · Europe/London", "London · Europe/London", locale);
    case "America/New_York":
      return tr("纽约 · America/New_York", "New York · America/New_York", locale);
    case "America/Los_Angeles":
      return tr("洛杉矶 · America/Los_Angeles", "Los Angeles · America/Los_Angeles", locale);
    default:
      return tz;
  }
}

export interface TimezoneOption {
  value: string;
  label: string;
  keywords?: string;
}

export function getTimezoneOptions(currentTz: string, locale?: Locale): TimezoneOption[] {
  const localTz = detectLocalTimezone();
  const seen = new Set<string>();
  const out: TimezoneOption[] = [];

  const pushTz = (tz: string, labelOverride?: string) => {
    const clean = tz.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push({
      value: clean,
      label: labelOverride ?? getCommonTimezoneLabel(clean, locale),
      keywords: clean,
    });
  };

  if (localTz) {
    const suffix = tr("（本机）", " (Local)", locale);
    pushTz(localTz, `${getCommonTimezoneLabel(localTz, locale)}${suffix}`);
  }
  for (const tz of COMMON_TIMEZONES) pushTz(tz);

  // Preserve valid legacy aliases even if absent from browser supportedValuesOf.
  if (currentTz.trim()) pushTz(currentTz);

  for (const tz of getSupportedTimezones()) pushTz(tz);

  return out;
}

export function formatPreviewRunTime(iso: string, timezone: string, locale?: Locale): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    const formatter = new Intl.DateTimeFormat(locale === "en" ? "en-US" : "zh-CN", {
      timeZone: timezone || undefined,
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    const parts = formatter.formatToParts(d);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    const mm = get("month");
    const dd = get("day");
    const wd = get("weekday");
    let hh = get("hour");
    if (hh === "24") hh = "00";
    const mi = get("minute");
    return `${mm}-${dd} (${wd}) ${hh}:${mi}`;
  } catch {
    const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
    if (m) return `${m[2]}-${m[3]} ${m[4]}:${m[5]}`;
    return iso;
  }
}

export function getMonthDaySkipHint(dayOfMonth: number, locale?: Locale): string {
  if (dayOfMonth < 29) return "";
  return tr(
    `每月 ${dayOfMonth} 日在没有这一天的月份会自动跳过`,
    `Months without day ${dayOfMonth} will be skipped automatically`,
    locale,
  );
}
