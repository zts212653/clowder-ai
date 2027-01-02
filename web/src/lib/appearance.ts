import { useSyncExternalStore } from "react";
import type { PluginInfo } from "./api.ts";
import { getActivePlugins, subscribeActivePlugins } from "./activePlugins.ts";
import { setWallpaperTheme } from "./wallpaperPrefs.ts";
import type { loadThemeSheet } from "./themeSheet.ts";

const key = "clowder-appearance-plugin";
const listeners = new Set<() => void>();
type State = { active?: PluginInfo; pending?: string; failed?: string; unavailable?: PluginInfo };
let state: State = {};
let installed: Awaited<ReturnType<typeof loadThemeSheet>> | undefined;
let request: AbortController | undefined;
let synced = false;
let tryOnSuspended = false;

function reconcileAppearance() {
  const wanted = synced ? state.pending ?? state.active?.id ?? state.unavailable?.id : read();
  synced = true;
  if (state.active && state.active.id !== wanted && !find(state.active.id)) {
    detach();
    remember();
    update({ pending: state.pending });
  }
  if (wanted || state.failed || request) void selectAppearance(wanted);
}

export function setAppearanceTryOnSuspended(suspended: boolean) {
  tryOnSuspended = suspended;
  if (suspended) {
    if (installed) {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(s => s !== installed!.sheet);
    }
    return;
  }
  if (state.active && !find(state.active.id)) {
    // Active theme was disabled/removed while try-on was open: drop stale sheet & preference,
    // preserving a newer selection made in another window if any.
    const saved = read();
    const otherTabChoice = saved && saved !== state.active.id ? saved : undefined;
    detach();
    if (!otherTabChoice) remember();
    update({});
    if (otherTabChoice) void selectAppearance(otherTabChoice);
    return;
  }
  if (installed && !document.adoptedStyleSheets.includes(installed.sheet)) {
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, installed.sheet];
  }
  if (state.active) {
    document.documentElement.dataset.airTheme = state.active.id;
  } else {
    delete document.documentElement.dataset.airTheme;
  }
  if (synced) {
    const saved = read();
    if (saved !== (state.active?.id ?? null)) {
      void selectAppearance(saved);
    }
  }
}
function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
function update(next: State) {
  state = next;
  setWallpaperTheme(state.active?.theme?.wallpaper ? state.active.id : undefined);
  for (const cb of listeners) cb();
}
export function useAppearance() {
  return useSyncExternalStore(subscribe, () => state, () => state);
}
export function useThemePackages() {
  const plugins = useSyncExternalStore(subscribeActivePlugins, getActivePlugins, getActivePlugins);
  return plugins.filter(p => p.theme?.apiVersion === 1);
}
type Feature = Exclude<keyof NonNullable<PluginInfo["theme"]>, "apiVersion">;
export function useAppearanceFeature(feature: Feature) {
  return useSyncExternalStore(subscribe, () => state.active?.theme?.[feature] === true, () => false);
}

function read() {
  try { return localStorage.getItem(key); } catch { return null; }
}
function remember(id?: string) {
  try {
    if (id) localStorage.setItem(key, id);
    else localStorage.removeItem(key);
  } catch { /* preferences are optional */ }
}
function detach() {
  delete document.documentElement.dataset.airTheme;
  installed?.dispose();
  installed = undefined;
}
function find(id?: string | null) {
  return getActivePlugins().find(p => p.id === id && p.theme?.apiVersion === 1);
}

// A disable/remove event or a newer choice must win over an unfinished fetch.
export async function selectAppearance(id?: string | null) {
  request?.abort();
  request = undefined;
  const plugin = find(id);
  if (!plugin) {
    detach();
    // During a host upgrade an enabled package can lose its theme metadata.
    // Keep only a previously saved selection. Disabling or removing it still resets it.
    const unavailable = id && read() === id ? getActivePlugins().find(p => p.id === id) : undefined;
    if (!unavailable) remember();
    update({ unavailable });
    return;
  }
  const controller = new AbortController();
  request = controller;
  update({ active: state.active, pending: plugin.id });
  const timer = setTimeout(() => controller.abort(), 10000);
  let loaded: typeof installed;
  try {
    const { loadThemeSheet } = await import("./themeSheet");
    loaded = await loadThemeSheet(plugin.id, controller.signal);
    if (controller !== request || !find(plugin.id)) {
      loaded.dispose();
      return;
    }
    controller.signal.throwIfAborted();
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, loaded.sheet];
    installed?.dispose();
    installed = loaded;
    document.documentElement.dataset.airTheme = plugin.id;
    remember(plugin.id);
    update({ active: plugin });
  } catch {
    loaded?.dispose();
    if (controller !== request) return;
    if (state.active?.id === plugin.id || !find(state.active?.id)) {
      detach();
      // A failed first selection is opt-in only. A saved theme can recover on
      // the next plugin snapshot, without clearing other windows' preferences.
      const unavailable = read() === plugin.id ? find(plugin.id) : undefined;
      if (!unavailable) remember();
      update({ failed: plugin.name, unavailable });
    } else {
      update({ active: state.active, failed: plugin.name });
    }
  } finally {
    clearTimeout(timer);
    if (controller === request) request = undefined;
  }
}

export function initAppearance() {
  // Emergency opt-out runs before a package can obscure Settings.
  if (new URLSearchParams(location.search).get("safeAppearance") === "1") {
    remember();
    return;
  }
  // Wait for the first real plugin snapshot before inspecting a saved choice.
  subscribeActivePlugins(() => {
    if (tryOnSuspended) return;
    reconcileAppearance();
  });
  window.addEventListener("storage", event => {
    if (tryOnSuspended) return;
    if (synced && (event.key === key || event.key === null)) void selectAppearance(read());
  });
}
