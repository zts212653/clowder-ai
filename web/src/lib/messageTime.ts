import type { Locale } from "./api/topicsTypes.ts";
import { formatLocaleTag } from "./i18n.ts";

/**
 * Formats a message timestamp for desktop timeline display:
 * - Same calendar day as `now`: `HH:mm` (e.g. `10:44` / `10:44 AM`)
 * - Different day in the same year: `MM/DD HH:mm` (locale-formatted)
 * - Different year: `YYYY/MM/DD HH:mm` (locale-formatted)
 */
export function formatMessageTime(
  iso: string,
  now: Date = new Date(),
  locale?: Locale,
): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const tag = formatLocaleTag(locale);
  const sameYear = d.getFullYear() === now.getFullYear();
  if (sameYear && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return d.toLocaleTimeString(tag, { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleString(tag, {
    ...(sameYear ? {} : { year: "numeric" }),
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** "10:12–10:16" within a day, both ends dated across days, a single time when they read the same. */
export function formatMessageTimeRange(startIso: string, endIso: string, now: Date = new Date(), locale?: Locale): string {
  const start = formatMessageTime(startIso, now, locale);
  const end = formatMessageTime(endIso, now, locale);
  if (!start || !end || start === end) return start || end;
  const endDate = new Date(endIso);
  const sameDay = new Date(startIso).toDateString() === endDate.toDateString();
  return sameDay ? `${start}–${formatMessageTime(endIso, endDate, locale)}` : `${start} – ${end}`;
}

export function formatMessageFullTime(iso: string, locale?: Locale): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(formatLocaleTag(locale), {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}
