import type {
  Approval,
  Locale,
  Message,
  Topic,
  TopicQueueSnapshot,
  UIStyle,
  Work,
} from "../../lib/api";
import { syncAndroidSystemBars } from "../../lib/androidBridge";
import { tr } from "../../lib/i18n";
import type { InboxPendingEntry } from "../../lib/inbox";
import type { RelayHostState } from "../../lib/relayClient";

export interface MobileRelayAppProps {
  initialPairError?: string;
}

export type MobileTab = "chats" | "inbox" | "friends" | "workbench";

export type MobileWorkbenchSection =
  | "home"
  | "works"
  | "memory"
  | "schedules"
  | "profiles"
  | "longterm"
  | "usage";

export type MobileSheet =
  | "none"
  | "devices"
  | "topicSettings"
  | "newTopic"
  | "filePreview";

export type ThemeChoice = "system" | "light" | "dark";
export type TopicQuickFilter = "all" | "active" | "unread" | "needs_reply" | "pinned" | "subtopics";

export interface MultiHostInboxEntry extends InboxPendingEntry {
  hostId: string;
  hostName: string;
}

export interface CachedTopicView {
  messages: Message[];
  approvals: Record<string, Approval>;
  activeAgents: string[];
  queue: TopicQueueSnapshot | null;
  works: Work[];
  hasMore: boolean;
  oldestSeq: number;
}

export const MOBILE_PAGE_LIMIT = 15;
export const TOPIC_CACHE_MAX = 15;
export const THEME_KEY = "clowder.mobile.theme";

export function readThemeChoice(): ThemeChoice {
  try {
    const v = localStorage.getItem(THEME_KEY);
    if (v === "light" || v === "dark" || v === "system") return v;
  } catch {
    // ignore
  }
  return "system";
}

export function resolveDocumentTheme(choice: ThemeChoice): "light" | "dark" {
  const prefersDark =
    typeof window !== "undefined" &&
    window.matchMedia &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  return choice === "system" ? (prefersDark ? "dark" : "light") : choice;
}

export function syncThemeColorMeta(resolved: "light" | "dark", uiStyle: UIStyle): void {
  if (typeof document === "undefined") return;
  const color = resolved === "dark" ? "#1c1c1b" : uiStyle === "catcafe" ? "#fffefb" : "#ffffff";
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    document.head.appendChild(meta);
  }
  meta.content = color;
  syncAndroidSystemBars(color, resolved === "dark");
}

export function topicStatusClass(status: Topic["status"]): string {
  if (status === "working") return "is-working";
  if (status === "needs_reply") return "is-needs-reply";
  if (status === "error") return "is-error";
  return "is-idle";
}

export function topicStatusLabel(
  status: Topic["status"] | undefined,
  online: boolean,
  statusKnown: boolean,
  locale: Locale,
): string {
  if (!statusKnown) return tr("连接中…", "Connecting…", locale);
  if (!online) return tr("离线", "Offline", locale);
  if (status === "working") return tr("干活中", "Working", locale);
  if (status === "needs_reply") return tr("等你回复", "Needs reply", locale);
  if (status === "error") return tr("出错了", "Error", locale);
  return tr("在线", "Online", locale);
}

export function deriveMobileShellStatus(
  activeHost: RelayHostState | undefined,
  activeTopic: Topic | undefined,
  effectiveActiveAgentsCount: number,
  topicsCount: number,
  timelineCount: number,
) {
  const isWorking = activeTopic?.status === "working" || effectiveActiveAgentsCount > 0;
  const statusDismissible = activeTopic?.status === "needs_reply" || activeTopic?.status === "error";
  const hostConnecting = Boolean(activeHost && !activeHost.statusKnown);
  const hostConfirmedOffline = Boolean(activeHost && activeHost.statusKnown && !activeHost.online);
  const hasLoadedContent = timelineCount > 0 || topicsCount > 0;
  const headerDotClass = hostConnecting
    ? "is-working"
    : !activeHost?.online
      ? "is-idle"
      : activeTopic && activeTopic.status !== "idle"
        ? topicStatusClass(activeTopic.status)
        : "is-on";
  return {
    isWorking,
    statusDismissible,
    hostConnecting,
    hostConfirmedOffline,
    hasLoadedContent,
    headerDotClass,
  };
}
