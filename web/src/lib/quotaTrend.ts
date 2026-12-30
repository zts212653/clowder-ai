import type { AccountsSnapshot, UsageQuotaCard, UsageQuotaWindow, UsageQuotasResponse } from "./api.ts";
import { inferWindowSpanMs, quotaNotStarted } from "./quotaPace.ts";

const HOUR = 3600000;
const DAY = 24 * HOUR;
const FIVE_MINUTES = 300000;
const durations = { "24h": DAY, "7d": 7 * DAY, "30d": 30 * DAY };
export type TrendRange = "cycle" | keyof typeof durations;

const cardKey = (c: UsageQuotaCard) => c.accountId || [c.provider, c.account].join("|");
const windowKey = (w: UsageQuotaWindow) => [w.group, w.name].join("|");

type Reading = { readAt?: string; error?: string };

// Failures retain the last successful readAt. Only a new reading can clear
// the failure; an older REST snapshot may still contain that same success.
function keepReading(previous?: Reading, incoming?: Reading) {
  if (!previous?.readAt) return false;
  if (!incoming?.readAt) return true;
  if (previous.readAt === incoming.readAt) return !!previous.error && !incoming.error;
  return Date.parse(incoming.readAt) < Date.parse(previous.readAt);
}

export function mergeAccountReadings(prev: AccountsSnapshot | null, next: AccountsSnapshot) {
  if (!prev) return next;
  const old = new Map(prev.accounts.map(a => [a.id, a]));
  const accounts = next.accounts.map(a => {
    const last = old.get(a.id);
    if (!last || !keepReading(last.quota, a.quota)) return a;
    return { ...a, quota: last.quota, lapsed: last.lapsed };
  });
  const oldProviders = new Map(prev.providers?.map(p => [p.id, p]));
  const providers = next.providers?.map(provider => {
    const keys = new Map(oldProviders.get(provider.id)?.keys.map(k => [k.id, k]));
    return { ...provider, keys: provider.keys.map(key => {
      const last = keys.get(key.id);
      if (!last || last.maskedKey !== key.maskedKey || !keepReading(last.probe, key.probe)) return key;
      return { ...key, probe: last.probe };
    }) };
  });
  return { ...next, accounts, providers };
}

export function mergeQuotasPreservingHistory(prev: UsageQuotasResponse | null, next: UsageQuotasResponse) {
  if (!prev) return next;
  const old = new Map(prev.cards.map(c => [cardKey(c), c]));
  const cards = next.cards.map(c => {
    const previous = old.get(cardKey(c));
    if (previous && keepReading(previous, c)) return previous;
    if (!previous || !c.windows?.length) return c;
    const windows = c.windows.map(w => {
      if (w.history?.length || w.display) return w;
      const history = previous.windows?.find(p => windowKey(p) === windowKey(w))?.history;
      if (!history?.length) return w;
      const at = c.readAt;
      if (c.error || !at || !(Date.parse(at) > Date.parse(history[history.length - 1].at))) return { ...w, history };
      return { ...w, history: [...history, { at, usedPercent: w.usedPercent }].slice(-192) };
    });
    return { ...c, windows };
  });
  return { ...next, cards };
}

interface Point { at: number; value: number }
type State = "paused" | "not_started" | "exhausted" | "insufficient" | "flat" | "safe" | "will_exhaust";
interface Forecast { state: State; end?: Point }

function predict(w: UsageQuotaWindow, active: Point[], now: number, reset: number, paused: boolean): Forecast {
  if (paused) return { state: "paused" };
  if (quotaNotStarted(w, now)) return { state: "not_started" };
  if (active.length < 2) return { state: "insufficient" };
  if (w.usedPercent >= 99.5) return { state: "exhausted" };
  if (now - active[0].at < FIVE_MINUTES) return { state: "insufficient" };
  let first = active[0];
  const recent = active.find(p => p.at >= now - DAY);
  if (recent && now - recent.at >= FIVE_MINUTES && w.usedPercent - recent.value > 0.1) first = recent;
  const delta = w.usedPercent - first.value;
  if (delta <= 0.1) {
    return { state: "flat", end: reset > now ? { at: reset, value: w.usedPercent } : undefined };
  }
  const rate = delta / (now - first.at);
  const eta = now + (100 - w.usedPercent) / rate;
  if (reset > now && eta >= reset) {
    return { state: "safe", end: { at: reset, value: w.usedPercent + rate * (reset - now) } };
  }
  if (!(reset > now) && eta - now > 60 * DAY) return { state: "insufficient" };
  return { state: "will_exhaust", end: { at: eta, value: 100 } };
}

export function buildQuotaTrendModel(windows: UsageQuotaWindow[], range: TrendRange, showRemaining: boolean, nowMs: number, paused = false, readAt?: string) {
  const numeric = windows.filter(w => !w.display && Number.isFinite(w.usedPercent));
  const selected = numeric.length > 5 ? numeric.sort((a, b) => b.usedPercent - a.usedPercent).slice(0, 5) : numeric;
  const display = (value: number) => showRemaining ? 100 - value : value;
  const flip = (p: Point) => ({ at: p.at, value: display(p.value) });
  let earliest = nowMs - HOUR;
  let start = Infinity;
  let end = nowMs;
  const series = selected.map(w => {
    const span = inferWindowSpanMs(w);
    const reset = Date.parse(w.resetsAt ?? "");
    const valid = span > 0 && reset > nowMs;
    const begin = valid ? reset - span : -Infinity;
    if (valid) {
      start = Math.min(start, begin, nowMs);
      end = Math.max(end, reset);
    }
    const samples = new Map<number, number>();
    for (const p of w.history ?? []) {
      const at = Date.parse(p.at);
      if (at <= nowMs + FIVE_MINUTES && Number.isFinite(p.usedPercent)) samples.set(Math.min(at, nowMs), p.usedPercent);
    }
    const sampled = Date.parse(readAt ?? "");
    if (!paused && sampled <= nowMs + FIVE_MINUTES) samples.set(Math.min(sampled, nowMs), w.usedPercent);
    const all = Array.from(samples, ([at, value]) => ({ at, value })).sort((a, b) => a.at - b.at);
    const active = all.filter(p => p.at >= begin - FIVE_MINUTES);
    let offset = active.length - 1;
    while (offset > 0 && active[offset - 1].value - active[offset].value < 15) offset--;
    const segment = active.slice(Math.max(0, offset));
    const last = segment.at(-1);
    const forecast = predict(last ? { ...w, usedPercent: last.value } : w, segment, last?.at ?? nowMs, reset, paused);
    if (segment.length) earliest = Math.min(earliest, segment[0].at);
    const points = range === "cycle" ? segment : all.filter(p => p.at >= nowMs - durations[range]);
    return {
      key: windowKey(w), name: w.name, value: display(w.usedPercent), points: points.map(flip),
      state: forecast.state, hasReset: reset > nowMs, etaMs: forecast.state === "will_exhaust" ? forecast.end?.at : undefined,
      projection: range === "cycle" && forecast.end ? flip(forecast.end) : undefined,
    };
  });
  const xStartMs = range === "cycle" ? (start < nowMs ? start : earliest) : nowMs - durations[range];
  const xEndMs = range === "cycle" ? end : nowMs;
  return { xStartMs, xEndMs, series, cold: series.every(s => s.points.length < 2) };
}

export function trendReading(series: ReturnType<typeof buildQuotaTrendModel>["series"][number], at: number) {
  const { points, state } = series;
  if (state === "not_started" || points.length < 2 || at < points[0].at || at > points[points.length - 1].at) return;
  return points.reduce((a, b) => Math.abs(a.at - at) <= Math.abs(b.at - at) ? a : b);
}

export function resetReminders(cards: UsageQuotaCard[], dismissed: string[], now = Date.now()) {
  const active = new Map(cards.filter(c => c.active).map(c => [c.provider, c]));
  return cards.flatMap(card => {
    const current = active.get(card.provider);
    if (!current || card.active || !card.accountId) return [];
    return card.windows.flatMap(w => {
      const key = card.accountId + ":" + w.resetsAt;
      const reset = Date.parse(w.resetsAt || "");
      return w.resetSoon && reset > now && !dismissed.includes(key) ? [{ card, current, w, key, reset }] : [];
    });
  }).sort((a, b) => a.reset - b.reset);
}
