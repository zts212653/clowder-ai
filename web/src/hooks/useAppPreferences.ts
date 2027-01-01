import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ThemePref } from "../components/SettingsModal";
import {
  api,
  type Agent,
  type CatCafePreset,
  type Locale,
  type LocalePref,
  type UIStyle,
  type UIStyleSnapshot,
  type UserProfile,
} from "../lib/api";
import { syncDesktopWindowAppearance } from "../lib/desktopBridge";
import { installDesktopExternalLinkInterceptor } from "../lib/externalLink";
import {
  createI18nContextValue,
  normalizeLocalePref,
  normalizeResolvedLocale,
  readCachedLocale,
  syncDocumentLang,
  writeCachedLocale,
} from "../lib/i18n";
import {
  clearSessionFoldOverrides,
  readReplyFoldMode,
  writeReplyFoldMode,
  type ReplyFoldMode,
} from "../lib/messageFold";
import {
  readNewTopicButtonPosition,
  writeNewTopicButtonPosition,
  type NewTopicButtonPosition,
} from "../lib/newTopicPrefs";
import { setCached, VIEW_CACHE_KEYS, type HostRelayPolicyCache } from "../lib/viewCache";
import {
  NOTIFICATION_PREFS_KEY,
  installAudioUnlocker,
  loadNotificationPrefs,
  normalizeNotificationPrefs,
  saveNotificationPrefs,
  setBrowserFaviconTheme,
  type NotificationPrefs,
} from "../lib/notifications";
import { tryQuickBrowser } from "../lib/openRouter";
import {
  CHAT_WIDTH_SPEC,
  SCENE_WIDTH_SPEC,
  SIDEBAR_WIDTH_SPEC,
  clampPaneWidth,
  getEffectiveSceneMaxWidth,
  getEffectiveSidebarMaxWidth,
  readSavedPaneWidth,
} from "../lib/paneWidth";
import {
  DEFAULT_CAT_CAFE_PRESETS,
  localizeCatCafePresets,
  readCachedUIStyle,
  readCachedUserProfile,
  writeCachedUIStyle,
  writeCachedUserProfile,
} from "../lib/uiStyle";
import { useSidebarCollapse } from "./useSidebarCollapse";

function readInitialTheme(): ThemePref {
  const saved = localStorage.getItem("clowder-theme");
  if (saved === "dark" || saved === "system" || saved === "light") return saved;
  return "light";
}

export interface UseAppPreferencesOptions {
  onAgentsSnapshot: (agents: Agent[]) => void;
  friendsOpen: boolean;
}

function useAppPreferenceEffects(params: {
  themePref: ThemePref;
  uiStyle: UIStyle;
  localePref: LocalePref;
  resolvedLocale: Locale;
  notificationPrefs: NotificationPrefs;
  setViewportWidth: (w: number) => void;
  setNotificationPrefs: (p: NotificationPrefs) => void;
  setHostOS: (os: string) => void;
}) {
  const {
    themePref,
    uiStyle,
    localePref,
    resolvedLocale,
    notificationPrefs,
    setViewportWidth,
    setNotificationPrefs,
    setHostOS,
  } = params;

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [setViewportWidth]);

  useEffect(() => {
    localStorage.setItem("clowder-theme", themePref);
    const apply = () => {
      const resolved =
        themePref === "system"
          ? window.matchMedia("(prefers-color-scheme: dark)").matches
            ? "dark"
            : "light"
          : themePref;
      const isDark = resolved === "dark";
      document.documentElement.dataset.theme = resolved;
      setBrowserFaviconTheme(isDark);
      const shellHex = getComputedStyle(document.documentElement).getPropertyValue("--shell").trim();
      const themeMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
      if (themeMeta) {
        themeMeta.setAttribute("content", shellHex || (isDark ? "#171412" : "#fffefb"));
      }
      void syncDesktopWindowAppearance(isDark, shellHex);
    };
    apply();
    if (themePref !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [themePref, uiStyle]);

  useEffect(() => {
    writeCachedUIStyle(uiStyle);
    document.documentElement.dataset.uiStyle = uiStyle;
  }, [uiStyle]);

  useEffect(() => {
    writeCachedLocale(localePref, resolvedLocale, "local");
    syncDocumentLang(resolvedLocale);
  }, [localePref, resolvedLocale]);

  useEffect(() => {
    saveNotificationPrefs(notificationPrefs);
  }, [notificationPrefs]);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== NOTIFICATION_PREFS_KEY || !e.newValue) return;
      try {
        setNotificationPrefs(normalizeNotificationPrefs(JSON.parse(e.newValue)));
      } catch {
        // ignore malformed storage sync
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [setNotificationPrefs]);

  useEffect(() => installAudioUnlocker(), []);
  useEffect(() => installDesktopExternalLinkInterceptor(tryQuickBrowser), []);

  useEffect(() => {
    void api
      .getHealth()
      .then((h) => {
        if (h.os) setHostOS(h.os);
        setCached<HostRelayPolicyCache>(VIEW_CACHE_KEYS.hostRelayPolicy, {
          remoteDevicesDisabled: Boolean(h.remoteDevicesDisabled),
          publicRelayDisabled: Boolean(h.publicRelayDisabled),
        });
      })
      .catch(() => {
        // fallback to client navigator platform
      });
  }, [setHostOS]);
}

function useUIStyleAndLocale(onAgentsSnapshot: (agents: Agent[]) => void) {
  const initialLocaleCache = useMemo(() => readCachedLocale("local"), []);
  const [uiStyle, setUIStyle] = useState<UIStyle>(readCachedUIStyle);
  const [localePref, setLocalePref] = useState<LocalePref>(initialLocaleCache.locale);
  const [resolvedLocale, setResolvedLocale] = useState<Locale>(initialLocaleCache.resolvedLocale);
  const [catPresets, setCatPresets] = useState<CatCafePreset[]>(() =>
    localizeCatCafePresets(DEFAULT_CAT_CAFE_PRESETS, initialLocaleCache.resolvedLocale),
  );
  const [userProfile, setUserProfile] = useState<UserProfile>(readCachedUserProfile);
  const onAgentsSnapshotRef = useRef(onAgentsSnapshot);
  onAgentsSnapshotRef.current = onAgentsSnapshot;

  const applyUserProfile = useCallback((prof: UserProfile) => {
    setUserProfile(prof);
    writeCachedUserProfile(prof);
  }, []);

  const applyUIStyleSnapshot = useCallback((snap: UIStyleSnapshot) => {
    if (snap.style) setUIStyle(snap.style);
    if (snap.locale !== undefined) setLocalePref(normalizeLocalePref(snap.locale));
    if (snap.resolvedLocale !== undefined) setResolvedLocale(normalizeResolvedLocale(snap.resolvedLocale));
    if (snap.presets?.length) setCatPresets(snap.presets);
    if (snap.userProfile) applyUserProfile(snap.userProfile);
    if (snap.agents) onAgentsSnapshotRef.current(snap.agents);
  }, [applyUserProfile]);

  const refreshUIStyle = useCallback(async () => {
    try {
      applyUIStyleSnapshot(await api.getUIStyle());
    } catch {
      // keep cached fallback
    }
  }, [applyUIStyleSnapshot]);

  const handleChangeUIStyle = useCallback(
    async (next: UIStyle) => applyUIStyleSnapshot(await api.setUIStyle(next)),
    [applyUIStyleSnapshot],
  );

  const handleChangeLocale = useCallback(
    async (next: LocalePref) => applyUIStyleSnapshot(await api.setLocale(next)),
    [applyUIStyleSnapshot],
  );

  const handleUpdateUserProfile = useCallback(
    async (patch: { name?: string; avatar?: string }) => {
      const updated = await api.updateUserProfile(patch);
      applyUserProfile(updated);
      return updated;
    },
    [applyUserProfile],
  );

  const uiStyleCtxValue = useMemo(
    () => ({
      uiStyle,
      presets: catPresets,
      userProfile,
      updateUserProfile: handleUpdateUserProfile,
    }),
    [uiStyle, catPresets, userProfile, handleUpdateUserProfile],
  );
  const i18nCtxValue = useMemo(
    () => createI18nContextValue(localePref, resolvedLocale),
    [localePref, resolvedLocale],
  );

  return {
    uiStyle, localePref, resolvedLocale, catPresets, setCatPresets,
    userProfile, applyUserProfile, handleUpdateUserProfile,
    applyUIStyleSnapshot, refreshUIStyle, handleChangeUIStyle, handleChangeLocale,
    uiStyleCtxValue, i18nCtxValue,
  };
}

export function useAppPreferences({ onAgentsSnapshot, friendsOpen }: UseAppPreferencesOptions) {
  const [themePref, setThemePref] = useState<ThemePref>(readInitialTheme);
  const [newTopicButtonPosition, setNewTopicButtonPosition] = useState<NewTopicButtonPosition>(
    () => readNewTopicButtonPosition(),
  );
  const [replyFoldMode, setReplyFoldMode] = useState<ReplyFoldMode>(() => readReplyFoldMode());
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440,
  );
  const [sidebarWidthPref, setSidebarWidthPref] = useState<number>(() =>
    readSavedPaneWidth(SIDEBAR_WIDTH_SPEC),
  );
  const [defaultSceneWidthPref] = useState<number>(() => readSavedPaneWidth(SCENE_WIDTH_SPEC));
  const [readingWidth, setReadingWidth] = useState(() => readSavedPaneWidth(CHAT_WIDTH_SPEC));
  const [hostOS, setHostOS] = useState<string>("");
  const [notificationPrefs, setNotificationPrefs] = useState<NotificationPrefs>(loadNotificationPrefs);
  const notificationPrefsRef = useRef<NotificationPrefs>(notificationPrefs);
  notificationPrefsRef.current = notificationPrefs;

  const styleLocale = useUIStyleAndLocale(onAgentsSnapshot);

  useAppPreferenceEffects({
    themePref,
    uiStyle: styleLocale.uiStyle,
    localePref: styleLocale.localePref,
    resolvedLocale: styleLocale.resolvedLocale,
    notificationPrefs,
    setViewportWidth,
    setNotificationPrefs,
    setHostOS,
  });

  const handleChangeNewTopicButtonPosition = useCallback((next: NewTopicButtonPosition) => {
    setNewTopicButtonPosition(next);
    writeNewTopicButtonPosition(next);
  }, []);

  const handleChangeReplyFoldMode = useCallback(
    (next: ReplyFoldMode) => {
      if (next === replyFoldMode) return;
      clearSessionFoldOverrides();
      setReplyFoldMode(next);
      writeReplyFoldMode(next);
    },
    [replyFoldMode],
  );

  const sidebarMaxWidth = getEffectiveSidebarMaxWidth(viewportWidth);
  const effectiveSidebarWidth = clampPaneWidth(sidebarWidthPref, SIDEBAR_WIDTH_SPEC, sidebarMaxWidth);
  const sidebarCollapse = useSidebarCollapse(viewportWidth, friendsOpen);
  const sceneMaxWidth = getEffectiveSceneMaxWidth(
    viewportWidth,
    sidebarCollapse.sidebarCollapsed ? 0 : effectiveSidebarWidth,
  );
  const comfortableReaderWidth = Math.min(sceneMaxWidth, Math.max(480, Math.round(viewportWidth * 0.44)));

  return {
    themePref, setThemePref, newTopicButtonPosition, handleChangeNewTopicButtonPosition,
    replyFoldMode, handleChangeReplyFoldMode, viewportWidth, sidebarWidthPref, setSidebarWidthPref,
    defaultSceneWidthPref, readingWidth, setReadingWidth, hostOS,
    notificationPrefs, setNotificationPrefs, notificationPrefsRef,
    ...styleLocale, ...sidebarCollapse, sidebarMaxWidth, effectiveSidebarWidth, sceneMaxWidth, comfortableReaderWidth,
  };
}
