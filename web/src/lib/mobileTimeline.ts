import type { Locale, Message } from "./api/topicsTypes.ts";
import { formatLocaleTag, tr } from "./i18n.ts";
import {
  classifyTimelineMessage,
  type TimelineItem,
  type TimelineMessageContext,
} from "./messagePresentation.ts";

/** Minimum time gap before inserting a new centered time divider in mobile chat. */
export const MOBILE_TIME_DIVIDER_GAP_MS = 5 * 60 * 1000;

export type MobileBubbleGroupPosition = "single" | "first" | "middle" | "last";

export function mobileBubbleGroupClass(pos: MobileBubbleGroupPosition = "single"): string {
  if (pos === "first") return " is-group-first";
  if (pos === "middle") return " is-group-mid";
  if (pos === "last") return " is-group-last";
  return "";
}

export interface AnnotatedMobileTimelineItem {
  item: TimelineItem;
  dividerTime: string;
  groupPosition: MobileBubbleGroupPosition;
  showSenderHeader: boolean;
  tightFollow: boolean;
}

function parseTimestampMs(iso?: string): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function isSameCalendarDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function formatClockHHMM(d: Date, locale?: Locale): string {
  try {
    return d.toLocaleTimeString(formatLocaleTag(locale), {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  }
}

/**
 * Formats a centered timeline divider label in WeChat-style relative form:
 * - Today: `23:14`
 * - Yesterday: `昨天 23:14` / `Yesterday 23:14`
 * - Same year: `12/25 14:20`
 * - Earlier year: `2025/12/25 14:20`
 */
export function formatMobileDividerTime(
  iso?: string,
  locale?: Locale,
  now: Date = new Date(),
): string {
  const ms = parseTimestampMs(iso);
  if (ms === null) return "";
  const d = new Date(ms);
  const clock = formatClockHHMM(d, locale);
  if (isSameCalendarDay(d, now)) return clock;

  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (isSameCalendarDay(d, yesterday)) {
    return `${tr("昨天", "Yesterday", locale)} ${clock}`;
  }
  const md = `${d.getMonth() + 1}/${d.getDate()}`;
  if (d.getFullYear() === now.getFullYear()) return `${md} ${clock}`;
  return `${d.getFullYear()}/${md} ${clock}`;
}

function firstItemTimestamp(item: TimelineItem): string | undefined {
  return item.kind === "dm_group" ? item.messages[0]?.createdAt : item.message.createdAt;
}

function bubbleClusterKey(
  msg: Message,
  ctx: TimelineMessageContext,
): string | null {
  const classified = classifyTimelineMessage(msg, ctx);
  if (classified.kind === "user") return "user:self";
  if (classified.kind === "group_human") {
    const speakerKey =
      classified.group.deviceId.trim() || classified.group.ownerName.trim();
    return speakerKey ? `peer:${speakerKey}` : null;
  }
  return null;
}

/**
 * Annotates mobile timeline items with:
 * 1. Centered quiet time dividers (first timed item, calendar day rollover, or >= 5m gap).
 * 2. Consecutive same-speaker human bubble grouping (collapsing repeated headers and
 *    tightening gaps for back-to-back messages within the same time cluster).
 */
export function annotateMobileTimelineItems(
  items: readonly TimelineItem[],
  ctx: TimelineMessageContext = {},
  now: Date = new Date(),
): AnnotatedMobileTimelineItem[] {
  const entries: AnnotatedMobileTimelineItem[] = [];
  let lastDividerMs: number | null = null;
  let lastDividerDate: Date | null = null;

  // Track active bubble cluster for consecutive human bubbles (peer or self).
  const clusterKeys: (string | null)[] = [];
  const itemTimesMs: (number | null)[] = [];

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const tsIso = firstItemTimestamp(item);
    const ms = parseTimestampMs(tsIso);
    itemTimesMs.push(ms);

    let dividerTime = "";
    if (ms !== null) {
      const curDate = new Date(ms);
      const dayChanged = lastDividerDate !== null && !isSameCalendarDay(curDate, lastDividerDate);
      const gapExceeded =
        lastDividerMs === null || ms - lastDividerMs >= MOBILE_TIME_DIVIDER_GAP_MS;
      if (dayChanged || gapExceeded) {
        dividerTime = formatMobileDividerTime(tsIso, ctx.locale, now);
        lastDividerMs = ms;
        lastDividerDate = curDate;
      }
    }

    const key = item.kind === "message" ? bubbleClusterKey(item.message, ctx) : null;
    clusterKeys.push(key);

    entries.push({
      item,
      dividerTime,
      groupPosition: "single",
      showSenderHeader: true,
      tightFollow: false,
    });
  }

  for (let i = 0; i < entries.length; i += 1) {
    const key = clusterKeys[i];
    if (!key) continue;

    const prevLinked =
      i > 0 &&
      !entries[i].dividerTime &&
      clusterKeys[i - 1] === key &&
      (itemTimesMs[i] === null ||
        itemTimesMs[i - 1] === null ||
        (itemTimesMs[i]! - itemTimesMs[i - 1]! < MOBILE_TIME_DIVIDER_GAP_MS));

    const nextLinked =
      i + 1 < entries.length &&
      !entries[i + 1].dividerTime &&
      clusterKeys[i + 1] === key &&
      (itemTimesMs[i + 1] === null ||
        itemTimesMs[i] === null ||
        (itemTimesMs[i + 1]! - itemTimesMs[i]! < MOBILE_TIME_DIVIDER_GAP_MS));

    let groupPosition: MobileBubbleGroupPosition = "single";
    if (prevLinked && nextLinked) groupPosition = "middle";
    else if (prevLinked) groupPosition = "last";
    else if (nextLinked) groupPosition = "first";

    entries[i].groupPosition = groupPosition;
    entries[i].showSenderHeader = !prevLinked;
    entries[i].tightFollow = prevLinked;
  }

  return entries;
}

/** Formats a compact single-line blockquote draft for the mobile "Quote" action. */
export function buildMobileQuoteDraft(
  senderName: string,
  content: string,
  locale?: Locale,
): string {
  const compact = content.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  const clipped = compact.length > 40 ? `${compact.slice(0, 40)}…` : compact;
  const who = senderName.trim();
  if (!who) return `> ${clipped}\n`;
  const sep = tr("：", ": ", locale);
  return `> ${who}${sep}${clipped}\n`;
}

/**
 * Guards bubble tap handlers so interactive controls, links, lightbox images, and active
 * native OS text selections never get hijacked by the bubble action popover.
 */
export function shouldIgnoreBubbleTap(
  target: EventTarget | null,
  selectionText?: string,
): boolean {
  const selected =
    selectionText !== undefined
      ? selectionText
      : typeof window !== "undefined"
        ? (window.getSelection?.()?.toString() ?? "")
        : "";
  if (selected.trim().length > 0) return true;
  if (!target || typeof target !== "object") return false;
  const el = target as { closest?: (selector: string) => unknown };
  if (typeof el.closest !== "function") return false;
  return Boolean(
    el.closest(
      "a, button, input, textarea, select, summary, [role='button'], [data-no-bubble-tap]",
    ),
  );
}
