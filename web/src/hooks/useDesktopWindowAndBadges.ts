import { useEffect, useMemo, useRef, useState } from "react";
import type { Approval, Locale, Topic, UIStyle } from "../lib/api";
import {
  fetchDesktopWindowState,
  isDesktopApp,
  setDesktopBadgeCount,
  subscribeDesktopWindowState,
  supportsEmbeddedBrowser,
} from "../lib/desktopBridge";
import {
  buildInboxPendingEntries,
  countUnreadBadgeTopics,
  formatDocumentTitleWithBadge,
} from "../lib/inbox";
import {
  summarizeBrowserAttention,
  updateBrowserAttentionBadge,
  type NotificationPrefs,
} from "../lib/notifications";
import { openQuickBrowserLink } from "../lib/openRouter";
import { getStyleCopy } from "../lib/uiStyle";

export interface UseDesktopWindowAndBadgesOptions {
  topics: Topic[];
  pendingApprovals: Approval[];
  activeTopicId: string | null;
  viewingActiveChat: boolean;
  notificationPrefs: NotificationPrefs;
  uiStyle: UIStyle;
  resolvedLocale: Locale;
  onToggleSearch: () => void;
}

function useWindowFocusAndShortcuts(onToggleSearch: () => void) {
  const [windowFixed, setWindowFixed] = useState(false);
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
        setWindowFixed(st.maximised || st.fullscreen);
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

  return { windowFixed, windowFocused, windowFocusedRef };
}

function useBadgeSyncEffects(params: {
  topics: Topic[];
  unreadBadgeCount: number;
  desktopBadgeCount: number;
  uiStyle: UIStyle;
  resolvedLocale: Locale;
}) {
  const { topics, unreadBadgeCount, desktopBadgeCount, uiStyle, resolvedLocale } = params;
  const [badgeFailed, setBadgeFailed] = useState(false);
  const [badgeRetry, setBadgeRetry] = useState(0);

  useEffect(() => {
    if (!isDesktopApp()) return;
    let current = true;
    void setDesktopBadgeCount(desktopBadgeCount).then((ok) => {
      if (current) setBadgeFailed(!ok);
    });
    return () => {
      current = false;
    };
  }, [desktopBadgeCount, badgeRetry]);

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
  topics,
  pendingApprovals,
  activeTopicId,
  viewingActiveChat,
  notificationPrefs,
  uiStyle,
  resolvedLocale,
  onToggleSearch,
}: UseDesktopWindowAndBadgesOptions) {
  const { windowFixed, windowFocused, windowFocusedRef } = useWindowFocusAndShortcuts(onToggleSearch);

  const inboxPendingCount = useMemo(
    () => buildInboxPendingEntries(pendingApprovals, topics).length,
    [pendingApprovals, topics],
  );
  const activeViewedTopicId = windowFocused && viewingActiveChat ? activeTopicId : null;
  const unreadBadgeCount = useMemo(
    () => countUnreadBadgeTopics(pendingApprovals, topics, { activeViewedTopicId }),
    [pendingApprovals, topics, activeViewedTopicId],
  );
  const desktopBadgeCount = notificationPrefs.desktopBadgeEnabled ? unreadBadgeCount : 0;

  const { badgeFailed, retryBadge } = useBadgeSyncEffects({
    topics,
    unreadBadgeCount,
    desktopBadgeCount,
    uiStyle,
    resolvedLocale,
  });

  const topicPendingCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of pendingApprovals) {
      if (a.status === "pending") map.set(a.topicId, (map.get(a.topicId) ?? 0) + 1);
    }
    return map;
  }, [pendingApprovals]);

  return {
    windowFixed,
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
