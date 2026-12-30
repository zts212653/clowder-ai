import type { UsageQuotasResponse } from "./api.ts";
import { resetReminders } from "./quotaTrend.ts";
import { getCached, subscribeCached, VIEW_CACHE_KEYS } from "./viewCache.ts";
import { useMemo, useState, useSyncExternalStore } from "react";

const key = "clowder.quota.remaining";
const change = "clowder:quota-display";
function subscribe(listener: () => void) {
  window.addEventListener(change, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(change, listener);
    window.removeEventListener("storage", listener);
  };
}
const remaining = () => localStorage.getItem(key) !== "false";
export function useQuotaDisplay() {
  return useSyncExternalStore(subscribe, remaining);
}
export function toggleQuotaDisplay() {
  localStorage.setItem(key, String(!remaining()));
  window.dispatchEvent(new Event(change));
}
export function quotaTime(iso: string) {
  return new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}
export function focusQuotaCard(id: string) {
  const card = document.getElementById(id);
  if (!card) return false;
  card.scrollIntoView({ block: "center" });
  card.animate([{ outline: "2px solid var(--blue)" }, { outline: "2px solid transparent" }], 2000);
  return true;
}

export function clearHiddenQuotaTarget(visible: boolean, clear: () => void) {
  if (!visible) clear();
}

export function openUsageViewFlow(clear: () => void, open: () => void) {
  clear();
  open();
}

export function openQuotaTrendFlow(id: string, open: () => void, target: (id: string) => void) {
  // Opening the view clears stale targets, so set the new one afterwards.
  open();
  target(id);
}

export function selectUsageTab<T extends string>(next: T, target: string | undefined, clear: (() => void) | undefined, select: (tab: T) => void) {
  if (target) clear?.();
  select(next);
}

export function drillUsageDay(day: string, filter: (day: string) => void, select: (tab: "requests") => void) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
  filter(day);
  select("requests");
}

export function resolveQuotaLocateAction(
  tab: string,
  quotaTarget: string | undefined,
  focusCard: (id: string) => boolean = focusQuotaCard,
): "none" | "switch_overview" | "clear" {
  if (!quotaTarget) return "none";
  if (tab !== "overview") return "switch_overview";
  return focusCard("quota-" + quotaTarget) ? "clear" : "none";
}

export function quotaTone(used: number) {
  return used >= 90 ? "danger" : used >= 75 ? "warn" : "ok";
}

const watchQuotas = (fn: () => void) => subscribeCached(VIEW_CACHE_KEYS.usageQuotas, fn);
const readQuotas = () => getCached<UsageQuotasResponse>(VIEW_CACHE_KEYS.usageQuotas);
const cycles = (kind: string) => localStorage.getItem("clowder.quota." + kind) || "";
const dismissed = () => cycles("dismissed");
type Reminder = ReturnType<typeof resetReminders>[number];

export function markCycles(kind: "dismissed" | "notified", items: Reminder[]) {
  const keys = new Set([...cycles(kind).split("\n"), ...items.map(i => i.key)]);
  const live = [...keys].filter(k => Date.parse(k.slice(k.indexOf(":") + 1)) > Date.now());
  localStorage.setItem("clowder.quota." + kind, live.join("\n"));
  window.dispatchEvent(new Event(change));
}
export const unnotified = (item: Reminder) => !cycles("notified").split("\n").includes(item.key);

export function useResetReminders() {
  const quotas = useSyncExternalStore(watchQuotas, readQuotas);
  const hidden = useSyncExternalStore(subscribe, dismissed);
  const minute = Math.floor(Date.now() / 60000);
  return useMemo(() => resetReminders(quotas?.cards ?? [], hidden.split("\n")), [quotas, hidden, minute]);
}

export function useReminderSwitch(switchAccount: (id: string) => Promise<unknown>) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState("");
  async function activate(item: Reminder) {
    setBusy(true);
    setFailed("");
    try { await switchAccount(item.card.accountId!); }
    catch { setFailed(item.key); }
    finally { setBusy(false); }
  }
  return { busy, failed, activate };
}
