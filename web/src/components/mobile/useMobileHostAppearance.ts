import { useCallback, useEffect, useMemo, useState, type CSSProperties } from "react";
import {
  api,
  type Agent,
  type CatCafePreset,
  type Locale,
  type LocalePref,
  type UIStyle,
  type UIStyleSnapshot,
  type UserProfile,
} from "../../lib/api";
import {
  createI18nContextValue,
  detectBrowserLocale,
  normalizeLocalePref,
  normalizeResolvedLocale,
  readCachedLocale,
  syncDocumentLang,
  writeCachedLocale,
} from "../../lib/i18n";
import { setBrowserFaviconTheme } from "../../lib/notifications";
import {
  DEFAULT_CAT_CAFE_PRESETS,
  DEFAULT_USER_PROFILE,
  localizeCatCafePresets,
  readCachedUIStyle,
  writeCachedUIStyle,
} from "../../lib/uiStyle";
import {
  THEME_KEY,
  readThemeChoice,
  resolveDocumentTheme,
  syncThemeColorMeta,
  type ThemeChoice,
} from "./mobileTypes";

export function useMobileHostAppearance(
  activeHostId: string,
  setAgents: React.Dispatch<React.SetStateAction<Agent[]>>,
) {
  const [uiStyle, setUiStyle] = useState<UIStyle>(() => readCachedUIStyle());
  const [localeState, setLocaleState] = useState<{
    localePref: LocalePref;
    resolvedLocale: Locale;
    catPresets: CatCafePreset[];
  }>(() => {
    const resolved = detectBrowserLocale();
    return {
      localePref: "zh-CN",
      resolvedLocale: resolved,
      catPresets: localizeCatCafePresets(DEFAULT_CAT_CAFE_PRESETS, resolved),
    };
  });
  const [userProfile, setUserProfile] = useState<UserProfile>(DEFAULT_USER_PROFILE);
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(() => readThemeChoice());
  const [viewportStyle, setViewportStyle] = useState<CSSProperties | undefined>(undefined);

  useEffect(() => {
    document.documentElement.dataset.uiStyle = uiStyle;
    writeCachedUIStyle(uiStyle);
    const applyTheme = () => {
      const resolved = resolveDocumentTheme(themeChoice);
      document.documentElement.dataset.theme = resolved;
      setBrowserFaviconTheme(resolved === "dark");
      syncThemeColorMeta(resolved, uiStyle);
    };
    applyTheme();
    try {
      localStorage.setItem(THEME_KEY, themeChoice);
    } catch {
      // ignore storage quota errors
    }
    if (themeChoice !== "system" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", applyTheme);
    return () => mq.removeEventListener("change", applyTheme);
  }, [themeChoice, uiStyle]);

  useEffect(() => {
    const vv = typeof window !== "undefined" ? window.visualViewport : null;
    if (!vv) return;
    const syncViewport = () => {
      const height = Math.round(vv.height);
      const top = Math.max(0, Math.round(vv.offsetTop));
      if (height > 0 && (Math.abs(height - window.innerHeight) > 4 || top > 0)) {
        setViewportStyle({ height: `${height}px`, top: `${top}px`, bottom: "auto" });
      } else {
        setViewportStyle(undefined);
      }
    };
    syncViewport();
    vv.addEventListener("resize", syncViewport);
    vv.addEventListener("scroll", syncViewport);
    return () => {
      vv.removeEventListener("resize", syncViewport);
      vv.removeEventListener("scroll", syncViewport);
    };
  }, []);

  useEffect(() => {
    syncDocumentLang(localeState.resolvedLocale);
  }, [localeState.resolvedLocale]);

  useEffect(() => {
    if (!activeHostId) {
      const browserLoc = detectBrowserLocale();
      setLocaleState({
        localePref: "zh-CN",
        resolvedLocale: browserLoc,
        catPresets: localizeCatCafePresets(DEFAULT_CAT_CAFE_PRESETS, browserLoc),
      });
      return;
    }
    const cached = readCachedLocale(activeHostId);
    setLocaleState({
      localePref: cached.locale,
      resolvedLocale: cached.resolvedLocale,
      catPresets: localizeCatCafePresets(DEFAULT_CAT_CAFE_PRESETS, cached.resolvedLocale),
    });
  }, [activeHostId]);

  const applyHostStyleSnapshot = useCallback(
    (styleSnap: UIStyleSnapshot, hostId: string) => {
      if (styleSnap.style) setUiStyle(styleSnap.style);
      const nextPref = normalizeLocalePref(styleSnap.locale);
      const nextResolved = normalizeResolvedLocale(styleSnap.resolvedLocale, detectBrowserLocale());
      if (hostId) writeCachedLocale(nextPref, nextResolved, hostId);
      setLocaleState((prev) => ({
        localePref: nextPref,
        resolvedLocale: nextResolved,
        catPresets: styleSnap.presets?.length ? styleSnap.presets : prev.catPresets,
      }));
      if (styleSnap.userProfile) setUserProfile(styleSnap.userProfile);
      if (styleSnap.agents) setAgents(styleSnap.agents);
    },
    [setAgents],
  );

  const setCatPresets = useCallback((presets: CatCafePreset[]) => {
    setLocaleState((prev) => ({ ...prev, catPresets: presets }));
  }, []);

  const handleUpdateUserProfile = useCallback(
    async (patch: { name?: string; avatar?: string }) => {
      const updated = await api.updateUserProfile(patch);
      setUserProfile(updated);
      return updated;
    },
    [],
  );

  const i18nCtxValue = useMemo(
    () => createI18nContextValue(localeState.localePref, localeState.resolvedLocale),
    [localeState.localePref, localeState.resolvedLocale],
  );
  const styleCtxVal = useMemo(
    () => ({
      uiStyle,
      presets: localeState.catPresets,
      userProfile,
      updateUserProfile: handleUpdateUserProfile,
    }),
    [uiStyle, localeState.catPresets, userProfile, handleUpdateUserProfile],
  );

  return {
    themeChoice,
    setThemeChoice,
    viewportStyle,
    resolvedLocale: localeState.resolvedLocale,
    i18nCtxValue,
    styleCtxVal,
    setCatPresets,
    applyHostStyleSnapshot,
  };
}
