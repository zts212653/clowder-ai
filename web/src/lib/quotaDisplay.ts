import { useSyncExternalStore } from "react";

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
