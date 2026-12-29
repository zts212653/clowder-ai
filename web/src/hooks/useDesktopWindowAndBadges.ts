import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Approval, CatCafePreset, FriendView, Locale, Topic, UIStyle } from "../lib/api";
import {
  fetchDesktopWindowState,
  isDesktopApp,
  setDesktopBadgeCount,
  subscribeDesktopTrayPrivacyChange,
  subscribeDesktopWindowState,
  supportsDesktopTraySocial,
  supportsEmbeddedBrowser,
} from "../lib/desktopBridge";
import {
  buildInboxPendingEntries,
  countUnreadBadgeTopics,
  formatDocumentTitleWithBadge,
} from "../lib/inbox";
import { isImeComposing } from "../lib/ime";
import {
  getThemeDarkSnapshot,
  subscribeThemeDark,
  summarizeBrowserAttention,
  updateBrowserAttentionBadge,
  type NotificationPrefs,
} from "../lib/notifications";
import { openQuickBrowserLink } from "../lib/openRouter";
import type { SidebarSocialItem } from "../lib/sidebarCatGroups";
import {
  advanceTraySocialFlashKey,
  buildDesktopTraySocialPayload,
  buildTraySocialAlertDrafts,
  createTraySocialFlashTracker,
  type TraySocialAlertDraft,
} from "../lib/traySocialAlerts";
import { getStyleCopy } from "../lib/uiStyle";

export interface UseDesktopWindowFocusOptions {
  pendingApprovals: Approval[];
  activeTopicId: string | null;
  viewingActiveChat: boolean;
  onToggleSearch: () => void;
}

export interface DesktopWindowFocusState {
  windowFocused: boolean;
  windowFocusedRef: React.RefObject<boolean>;
  activeViewedTopicId: string | null;
  topicPendingCounts: Map<string, number>;
}

export interface UseDesktopWindowAndBadgesOptions {
  focusState: DesktopWindowFocusState;
  topics: Topic[];
  topicsLoaded: boolean;
  pendingApprovals: Approval[];
  socialItems: readonly SidebarSocialItem[];
  friends: readonly FriendView[];
  catPresets: readonly CatCafePreset[];
  notificationPrefs: NotificationPrefs;
  onChangeTrayHidePreview?: (hidePreview: boolean) => void;
  uiStyle: UIStyle;
  resolvedLocale: Locale;
}

export function useDesktopWindowFocus({
  pendingApprovals,
  activeTopicId,
  viewingActiveChat,
  onToggleSearch,
}: UseDesktopWindowFocusOptions): DesktopWindowFocusState {
  const [windowFocused, setWindowFocused] = useState<boolean>(() => {
    if (typeof document === "undefined") return true;
    if (isDesktopApp()) return document.visibilityState === "visible";
    return document.visibilityState === "visible" && document.hasFocus();
  });
  const windowFocusedRef = useRef<boolean>(windowFocused);
  windowFocusedRef.current = windowFocused;

  const onToggleSearchRef = useRef(onToggleSearch);
  onToggleSearchRef.current = onToggleSearch;

  useEffect(() => {
    if (isDesktopApp()) {
      let active = true;
      let nativeFocused = true;
      let domFocused = document.hasFocus();
      const sync = () => {
        setWindowFocused(document.visibilityState === "visible" && (nativeFocused || domFocused));
      };
      const applyNativeState = (st: { maximised: boolean; fullscreen: boolean; focused: boolean } | null) => {
        if (!active || !st) return;
        nativeFocused = st.focused;
        sync();
      };
      void fetchDesktopWindowState().then(applyNativeState);
      const unsub = subscribeDesktopWindowState(applyNativeState);
      const onFocus = () => {
        domFocused = true;
        sync();
      };
      const onBlur = () => {
        domFocused = false;
        sync();
      };
      const onVis = () => {
        domFocused = document.hasFocus();
        sync();
        if (document.visibilityState === "visible") {
          void fetchDesktopWindowState().then(applyNativeState);
        }
      };
      window.addEventListener("focus", onFocus);
      window.addEventListener("blur", onBlur);
      document.addEventListener("visibilitychange", onVis);
      return () => {
        active = false;
        unsub();
        window.removeEventListener("focus", onFocus);
        window.removeEventListener("blur", onBlur);
        document.removeEventListener("visibilitychange", onVis);
      };
    }
    const sync = () => {
      setWindowFocused(document.visibilityState === "visible" && document.hasFocus());
    };
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        onToggleSearchRef.current();
        return;
      }
      if (
        (e.metaKey || e.ctrlKey) &&
        e.shiftKey &&
        e.key.toLowerCase() === "b" &&
        supportsEmbeddedBrowser()
      ) {
        e.preventDefault();
        void openQuickBrowserLink();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const activeViewedTopicId = windowFocused && viewingActiveChat ? activeTopicId : null;
  const topicPendingCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of pendingApprovals) {
      if (a.status === "pending") map.set(a.topicId, (map.get(a.topicId) ?? 0) + 1);
    }
    return map;
  }, [pendingApprovals]);

  return { windowFocused, windowFocusedRef, activeViewedTopicId, topicPendingCounts };
}

interface DesktopBadgeSyncInput {
  count: number;
  socialSupported: boolean;
  mode: NotificationPrefs["trayFriendStyle"];
  hidePreview: boolean;
  dark: boolean;
  flashKey: string;
  totalUnread: number;
  drafts: readonly TraySocialAlertDraft[];
}

function serializeBadgeSyncKey(s: DesktopBadgeSyncInput): string {
  const head = `${s.count}|${s.socialSupported ? 1 : 0}|${s.mode}|${s.hidePreview ? 1 : 0}|${s.dark ? 1 : 0}|${s.flashKey}|${s.totalUnread}`;
  if (!s.socialSupported || s.mode === "off" || s.drafts.length === 0) return head;
  const rows = s.drafts.slice(0, 8).map(
    (d) => `${d.topicId}\x1f${d.name}\x1f${d.preview}\x1f${d.time}\x1f${d.unread}\x1f${d.kind}\x1f${d.avatar.key}`,
  );
  return `${head}::${rows.join("\x1e")}`;
}

function useBadgeSyncEffects(params: {
  topics: Topic[];
  unreadBadgeCount: number;
  syncInput: DesktopBadgeSyncInput;
  onChangeTrayHidePreview?: (hidePreview: boolean) => void;
  uiStyle: UIStyle;
  resolvedLocale: Locale;
}) {
  const { topics, unreadBadgeCount, syncInput, onChangeTrayHidePreview, uiStyle, resolvedLocale } = params;
  const [badgeFailed, setBadgeFailed] = useState(false);
  const [badgeRetry, setBadgeRetry] = useState(0);

  const onChangeHideRef = useRef(onChangeTrayHidePreview);
  onChangeHideRef.current = onChangeTrayHidePreview;

  useEffect(() => {
    if (!supportsDesktopTraySocial()) return;
    return subscribeDesktopTrayPrivacyChange((hidePreview) => {
      onChangeHideRef.current?.(hidePreview);
    });
  }, []);

  const syncKey = serializeBadgeSyncKey(syncInput);
  const latestSyncRef = useRef(syncInput);
  latestSyncRef.current = syncInput;

  useEffect(() => {
    if (!isDesktopApp()) return;
    let current = true;
    const snap = latestSyncRef.current;
    const send = async () => {
      const social = snap.socialSupported
        ? await buildDesktopTraySocialPayload({
            mode: snap.mode,
            hidePreview: snap.hidePreview,
            dark: snap.dark,
            drafts: snap.drafts,
            totalUnread: snap.totalUnread,
            flashKey: snap.flashKey,
          })
        : undefined;
      if (!current) return;
      const ok = await setDesktopBadgeCount(snap.count, social);
      if (current) setBadgeFailed(!ok);
    };
    void send();
    return () => {
      current = false;
    };
  }, [syncKey, badgeRetry]);

  const brandTitle = getStyleCopy(uiStyle, resolvedLocale).brandTitle;

  useEffect(() => {
    document.title = formatDocumentTitleWithBadge(unreadBadgeCount, brandTitle);
    if (isDesktopApp()) return;
    const nav = navigator as Navigator & {
      setAppBadge?: (count?: number) => Promise<void>;
      clearAppBadge?: () => Promise<void>;
    };
    if (unreadBadgeCount > 0) void nav.setAppBadge?.(unreadBadgeCount)?.catch(() => {});
    else void nav.clearAppBadge?.()?.catch(() => {});
  }, [unreadBadgeCount, brandTitle]);

  useEffect(() => {
    const { urgentCount, hasError } = summarizeBrowserAttention(topics);
    updateBrowserAttentionBadge(urgentCount, hasError);
  }, [topics]);

  return { badgeFailed, retryBadge: () => setBadgeRetry((value) => value + 1) };
}

export function useDesktopWindowAndBadges({
  focusState,
  topics,
  topicsLoaded,
  pendingApprovals,
  socialItems,
  friends,
  catPresets,
  notificationPrefs,
  onChangeTrayHidePreview,
  uiStyle,
  resolvedLocale,
}: UseDesktopWindowAndBadgesOptions) {
  const { windowFocused, windowFocusedRef, activeViewedTopicId, topicPendingCounts } = focusState;
  const isDark = useSyncExternalStore(subscribeThemeDark, getThemeDarkSnapshot, () => false);
  const socialSupported = supportsDesktopTraySocial();

  const inboxPendingCount = useMemo(
    () => buildInboxPendingEntries(pendingApprovals, topics).length,
    [pendingApprovals, topics],
  );
  const friendsByDeviceId = useMemo(
    () => new Map<string, FriendView>(friends.map((f) => [f.deviceId, f])),
    [friends],
  );
  const presetAvatarByAdapter = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of catPresets) {
      if (p.adapter && p.avatar) map.set(p.adapter, p.avatar);
    }
    return map;
  }, [catPresets]);

  const socialBuild = useMemo(
    () =>
      buildTraySocialAlertDrafts({
        socialItems,
        topics,
        friendsByDeviceId,
        activeViewedTopicId,
        resolvedLocale,
        presetAvatarByAdapter,
      }),
    [socialItems, topics, friendsByDeviceId, activeViewedTopicId, resolvedLocale, presetAvatarByAdapter],
  );

  const traySocialActive = socialSupported && notificationPrefs.trayFriendStyle !== "off";
  const flashTrackerRef = useRef(createTraySocialFlashTracker());
  const socialFlashKey = useMemo(
    () =>
      advanceTraySocialFlashKey(flashTrackerRef.current, socialBuild.items, {
        ready: topicsLoaded,
        allowFlash: traySocialActive && !notificationPrefs.muted,
      }),
    [traySocialActive, notificationPrefs.muted, topicsLoaded, socialBuild.items],
  );

  const unreadBadgeCount = useMemo(
    () => countUnreadBadgeTopics(pendingApprovals, topics, { activeViewedTopicId }),
    [pendingApprovals, topics, activeViewedTopicId],
  );
  const splitSocialFromNumericBadge = traySocialActive && socialBuild.topicIds.size > 0;
  const numericBadgeCount = useMemo(
    () =>
      splitSocialFromNumericBadge
        ? countUnreadBadgeTopics(pendingApprovals, topics, {
            activeViewedTopicId,
            excludeTopicIds: socialBuild.topicIds,
          })
        : unreadBadgeCount,
    [splitSocialFromNumericBadge, pendingApprovals, topics, activeViewedTopicId, socialBuild.topicIds, unreadBadgeCount],
  );

  const { badgeFailed, retryBadge } = useBadgeSyncEffects({
    topics,
    unreadBadgeCount,
    syncInput: {
      count: notificationPrefs.desktopBadgeEnabled ? numericBadgeCount : 0,
      socialSupported,
      mode: notificationPrefs.trayFriendStyle,
      hidePreview: notificationPrefs.trayFriendHidePreview,
      dark: isDark,
      flashKey: socialFlashKey,
      totalUnread: socialBuild.totalUnread,
      drafts: socialBuild.items,
    },
    onChangeTrayHidePreview,
    uiStyle,
    resolvedLocale,
  });

  return {
    windowFocused,
    windowFocusedRef,
    activeViewedTopicId,
    inboxPendingCount,
    unreadBadgeCount,
    topicPendingCounts,
    badgeFailed,
    retryBadge,
  };
}
