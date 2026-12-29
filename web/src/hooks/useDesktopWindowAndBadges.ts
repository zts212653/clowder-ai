import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Approval, CatCafePreset, FriendView, Locale, Topic, UIStyle } from "../lib/api";
import {
  fetchDesktopWindowState,
  isDesktopApp,
  setDesktopBadgeCount,
  subscribeDesktopTrayPrivacyChange,
  subscribeDesktopWindowState,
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

function serializeSocialSyncSignature(args: {
  desktopBadgeCount: number;
  workBadgeCount: number;
  mode: NotificationPrefs["trayFriendStyle"];
  hidePreview: boolean;
  dark: boolean;
  flashKey: string;
  totalUnread: number;
  drafts: readonly TraySocialAlertDraft[];
}): string {
  const head = `${args.desktopBadgeCount}|${args.workBadgeCount}|${args.mode}|${args.hidePreview ? 1 : 0}|${args.dark ? 1 : 0}|${args.flashKey}|${args.totalUnread}`;
  if (args.mode === "off" || args.drafts.length === 0) return head;
  const rows = args.drafts.map(
    (d) => `${d.topicId}\x1f${d.name}\x1f${d.preview}\x1f${d.time}\x1f${d.unread}\x1f${d.kind}\x1f${d.avatar.key}`,
  );
  return `${head}::${rows.join("\x1e")}`;
}

function useBadgeSyncEffects(params: {
  topics: Topic[];
  unreadBadgeCount: number;
  desktopBadgeCount: number;
  workBadgeCount: number;
  socialMode: NotificationPrefs["trayFriendStyle"];
  socialHidePreview: boolean;
  socialDark: boolean;
  socialDrafts: readonly TraySocialAlertDraft[];
  socialTotalUnread: number;
  socialFlashKey: string;
  onChangeTrayHidePreview?: (hidePreview: boolean) => void;
  uiStyle: UIStyle;
  resolvedLocale: Locale;
}) {
  const {
    topics,
    unreadBadgeCount,
    desktopBadgeCount,
    workBadgeCount,
    socialMode,
    socialHidePreview,
    socialDark,
    socialDrafts,
    socialTotalUnread,
    socialFlashKey,
    onChangeTrayHidePreview,
    uiStyle,
    resolvedLocale,
  } = params;
  const [badgeFailed, setBadgeFailed] = useState(false);
  const [badgeRetry, setBadgeRetry] = useState(0);

  const onChangeHideRef = useRef(onChangeTrayHidePreview);
  onChangeHideRef.current = onChangeTrayHidePreview;

  useEffect(() => {
    if (!isDesktopApp()) return;
    return subscribeDesktopTrayPrivacyChange((hidePreview) => {
      onChangeHideRef.current?.(hidePreview);
    });
  }, []);

  const syncSig = useMemo(
    () =>
      serializeSocialSyncSignature({
        desktopBadgeCount,
        workBadgeCount,
        mode: socialMode,
        hidePreview: socialHidePreview,
        dark: socialDark,
        flashKey: socialFlashKey,
        totalUnread: socialTotalUnread,
        drafts: socialDrafts,
      }),
    [
      desktopBadgeCount,
      workBadgeCount,
      socialMode,
      socialHidePreview,
      socialDark,
      socialFlashKey,
      socialTotalUnread,
      socialDrafts,
    ],
  );

  const latestSyncInputsRef = useRef({
    desktopBadgeCount,
    workBadgeCount,
    socialMode,
    socialHidePreview,
    socialDark,
    socialDrafts,
    socialTotalUnread,
    socialFlashKey,
  });
  latestSyncInputsRef.current = {
    desktopBadgeCount,
    workBadgeCount,
    socialMode,
    socialHidePreview,
    socialDark,
    socialDrafts,
    socialTotalUnread,
    socialFlashKey,
  };

  useEffect(() => {
    if (!isDesktopApp()) return;
    let current = true;
    const snap = latestSyncInputsRef.current;
    void buildDesktopTraySocialPayload({
      mode: snap.socialMode,
      hidePreview: snap.socialHidePreview,
      dark: snap.socialDark,
      drafts: snap.socialDrafts,
      totalUnread: snap.socialTotalUnread,
      flashKey: snap.socialFlashKey,
    }).then((social) => {
      if (!current) return;
      void setDesktopBadgeCount(snap.desktopBadgeCount, {
        workCount: snap.workBadgeCount,
        social,
      }).then((ok) => {
        if (current) setBadgeFailed(!ok);
      });
    });
    return () => {
      current = false;
    };
  }, [syncSig, badgeRetry]);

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

  const flashTrackerRef = useRef(createTraySocialFlashTracker());
  const socialFlashKey = useMemo(() => {
    if (notificationPrefs.trayFriendStyle === "off") {
      return advanceTraySocialFlashKey(flashTrackerRef.current, []);
    }
    return advanceTraySocialFlashKey(flashTrackerRef.current, socialBuild.items);
  }, [notificationPrefs.trayFriendStyle, socialBuild.items]);

  const unreadBadgeCount = useMemo(
    () => countUnreadBadgeTopics(pendingApprovals, topics, { activeViewedTopicId }),
    [pendingApprovals, topics, activeViewedTopicId],
  );
  const splitSocialFromNumericBadge =
    isDesktopApp() && notificationPrefs.trayFriendStyle !== "off" && socialBuild.topicIds.size > 0;
  const workUnreadBadgeCount = useMemo(
    () =>
      splitSocialFromNumericBadge
        ? countUnreadBadgeTopics(pendingApprovals, topics, {
            activeViewedTopicId,
            excludeTopicIds: socialBuild.topicIds,
          })
        : unreadBadgeCount,
    [splitSocialFromNumericBadge, pendingApprovals, topics, activeViewedTopicId, socialBuild.topicIds, unreadBadgeCount],
  );

  const desktopBadgeCount = notificationPrefs.desktopBadgeEnabled ? workUnreadBadgeCount : 0;

  const { badgeFailed, retryBadge } = useBadgeSyncEffects({
    topics,
    unreadBadgeCount,
    desktopBadgeCount,
    workBadgeCount: desktopBadgeCount,
    socialMode: notificationPrefs.trayFriendStyle,
    socialHidePreview: notificationPrefs.trayFriendHidePreview,
    socialDark: isDark,
    socialDrafts: socialBuild.items,
    socialTotalUnread: socialBuild.totalUnread,
    socialFlashKey,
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
