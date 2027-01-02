import { useSyncExternalStore } from "react";
import {
  findContentProvider,
  getActivePlugins,
  slotOf,
  subscribeActivePlugins,
  syncActivePlugins,
  type ActivePluginSlot,
} from "../lib/activePlugins";
import { api, subscribeGlobalEvents } from "../lib/api";
import { relayClient } from "../lib/relayClient";

export type { ActivePluginSlot } from "../lib/activePlugins";

let booted = false;

async function refreshPlugins() {
  if (relayClient.isRemoteMode()) return;
  const previous = getActivePlugins();
  try {
    const { plugins } = await api.listPlugins();
    // A settings change or SSE update may have overtaken the initial request.
    if (previous === getActivePlugins()) syncActivePlugins(plugins ?? []);
  } catch { /* keep last known */ }
}

function subscribePlugins(cb: () => void) {
  const unsubscribe = subscribeActivePlugins(cb);
  if (!booted) {
    booted = true;
    subscribeGlobalEvents({
      // The plugin registry may have changed while the event stream was offline.
      onReady: () => { void refreshPlugins(); },
      onPluginsUpdated: ({ plugins }) => syncActivePlugins(plugins ?? []),
    });
    void refreshPlugins();
  }
  return unsubscribe;
}

const useActivePlugins = () => useSyncExternalStore(subscribePlugins, getActivePlugins, getActivePlugins);

export function usePluginSlots(slot: "composer_toolbar" | "sidebar_nav"): ActivePluginSlot[] {
  const plugins = useActivePlugins();
  if (relayClient.isRemoteMode()) return [];
  return plugins.flatMap((p) => (p.uiSlots ?? []).filter((s) => s?.slot === slot && s.entry?.trim()).map((s) => slotOf(p, s.entry, s.title)));
}

export function useContentProvider(fileName?: string): ActivePluginSlot | null {
  return findContentProvider(useActivePlugins(), fileName);
}
