import { isHiddenSubtopic } from "./topicFilter.ts";
import type { Topic, Work } from "./api";
import {
  getBrandIconSrc,
  getThemeDarkSnapshot,
  resetBrowserAttentionBadgeForTest,
  setBrowserFaviconTheme,
  subscribeThemeDark,
  updateBrowserAttentionBadge,
} from "./brandIcon.ts";
export {
  getBrandIconSrc,
  getThemeDarkSnapshot,
  resetBrowserAttentionBadgeForTest,
  setBrowserFaviconTheme,
  subscribeThemeDark,
  updateBrowserAttentionBadge,
};
import { isAccountIneligible, isAuthErrorText } from "./authError.ts";
import {
  clearDesktopNativeNotification,
  fetchDesktopNotificationPermission,
  isDesktopApp,
  requestDesktopNativePermission,
  sendDesktopNativeNotification,
  subscribeDesktopNotificationClicks,
} from "./desktopBridge.ts";
import { tr } from "./i18n.ts";
import { getTopicDisplayTitle } from "./topicTitle.ts";

export type NotificationKind = "ping" | "error" | "done" | "work";
export type NotificationScope = "unfocused" | "always";
export type SoundVolume = "low" | "medium" | "high";
export type TrayFriendAlertStyle = "avatar" | "dot" | "off";
export type DesktopPermissionState = "granted" | "denied" | "default" | "unsupported" | "insecure";

export interface NotificationPrefs {
  /** Quick mute toggle (silences both desktop notifications and sounds). */
  muted: boolean;
  /** Whether browser desktop notifications are enabled (requires browser permission). */
  desktopBadgeEnabled: boolean;
  /** How desktop tray icons alert on unread friend and cat-group chats. */
  trayFriendStyle: TrayFriendAlertStyle;
  /** Whether to mask message preview text inside the desktop tray hover popover. */
  trayFriendHidePreview: boolean;
  desktopEnabled: boolean;
  /** Whether notification sounds are enabled. */
  soundEnabled: boolean;
  /** Volume preset for audio cues. */
  soundVolume: SoundVolume;
  /** When to fire alerts: only when not focused on that topic, or always. */
  scope: NotificationScope;
  /** Per-category toggles. */
  events: {
    ping: boolean;
    error: boolean;
    done: boolean;
    work: boolean;
  };
}

export interface DetectedAlert {
  kind: NotificationKind;
  topicId: string;
  workId?: string;
  workVersion?: number;
  title: string;
  body: string;
  /** Stable key for deduplicating duplicate SSE frames & multi-tab echo. */
  dedupeKey: string;
  /** Browser Notification.tag so updates to the same topic replace older popups. */
  tag: string;
}

export interface FocusContext {
  /** Whether the browser window/tab is both visible and focused. */
  windowFocused: boolean;
  /** Currently viewed topic ID when the user is on the chat view (null on works/library/usage/new). */
  viewedTopicId: string | null;
}

export interface DetectTopicOptions {
  /** True when this client recently invoked cancel/stop on this topic. */
  suppressedStop?: boolean;
  /** True when completion (`done`) alerts are silenced (e.g. a silent recurring schedule). */
  suppressedDone?: boolean;
  /** Previously emitted ping note for this topic, to prevent duplicate ping when settling from working -> needs_reply. */
  lastPingNote?: string;
}

export const NOTIFICATION_PREFS_KEY = "clowder-notifications-v1";
const SYNC_CHANNEL_NAME = "clowder-notify-sync-v1";

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  muted: false,
  desktopBadgeEnabled: true,
  trayFriendStyle: "avatar",
  trayFriendHidePreview: false,
  desktopEnabled: true,
  soundEnabled: true,
  soundVolume: "medium",
  scope: "unfocused",
  events: {
    ping: true,
    error: true,
    done: true,
    work: true,
  },
};

export function normalizeNotificationPrefs(raw: unknown): NotificationPrefs {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_NOTIFICATION_PREFS, events: { ...DEFAULT_NOTIFICATION_PREFS.events } };
  }
  const obj = raw as Record<string, unknown>;
  const rawEvents =
    obj.events && typeof obj.events === "object" ? (obj.events as Record<string, unknown>) : {};
  const scope: NotificationScope = obj.scope === "always" ? "always" : "unfocused";
  const soundVolume: SoundVolume =
    obj.soundVolume === "low" || obj.soundVolume === "high" ? obj.soundVolume : "medium";
  const trayFriendStyle: TrayFriendAlertStyle =
    obj.trayFriendStyle === "dot" || obj.trayFriendStyle === "off" ? obj.trayFriendStyle : "avatar";

  return {
    muted: typeof obj.muted === "boolean" ? obj.muted : DEFAULT_NOTIFICATION_PREFS.muted,
    desktopBadgeEnabled: obj.desktopBadgeEnabled !== false,
    trayFriendStyle,
    trayFriendHidePreview: obj.trayFriendHidePreview === true,
    desktopEnabled:
      typeof obj.desktopEnabled === "boolean"
        ? obj.desktopEnabled
        : DEFAULT_NOTIFICATION_PREFS.desktopEnabled,
    soundEnabled:
      typeof obj.soundEnabled === "boolean"
        ? obj.soundEnabled
        : DEFAULT_NOTIFICATION_PREFS.soundEnabled,
    soundVolume,
    scope,
    events: {
      ping: typeof rawEvents.ping === "boolean" ? rawEvents.ping : DEFAULT_NOTIFICATION_PREFS.events.ping,
      error:
        typeof rawEvents.error === "boolean" ? rawEvents.error : DEFAULT_NOTIFICATION_PREFS.events.error,
      done: typeof rawEvents.done === "boolean" ? rawEvents.done : DEFAULT_NOTIFICATION_PREFS.events.done,
      work: typeof rawEvents.work === "boolean" ? rawEvents.work : DEFAULT_NOTIFICATION_PREFS.events.work,
    },
  };
}

export function loadNotificationPrefs(): NotificationPrefs {
  try {
    const raw = localStorage.getItem(NOTIFICATION_PREFS_KEY);
    if (!raw) return normalizeNotificationPrefs(null);
    return normalizeNotificationPrefs(JSON.parse(raw));
  } catch {
    return normalizeNotificationPrefs(null);
  }
}

export function saveNotificationPrefs(prefs: NotificationPrefs): void {
  try {
    localStorage.setItem(NOTIFICATION_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage errors
  }
}

let cachedNativePerm: DesktopPermissionState = "default";
const permListeners = new Set<(state: DesktopPermissionState) => void>();

function setCachedNativePerm(next: DesktopPermissionState): void {
  if (cachedNativePerm === next) return;
  cachedNativePerm = next;
  for (const fn of permListeners) {
    try {
      fn(next);
    } catch {
      // ignore listener errors
    }
  }
}

export function subscribeDesktopPermissionChange(
  listener: (state: DesktopPermissionState) => void,
): () => void {
  permListeners.add(listener);
  return () => {
    permListeners.delete(listener);
  };
}

export async function refreshDesktopPermissionState(): Promise<DesktopPermissionState> {
  if (!isDesktopApp()) {
    return getDesktopPermissionState();
  }
  const state = await fetchDesktopNotificationPermission();
  setCachedNativePerm(state);
  return state;
}

export function getDesktopPermissionState(): DesktopPermissionState {
  if (isDesktopApp()) {
    return cachedNativePerm;
  }
  if (typeof window === "undefined") return "unsupported";
  if (typeof window.isSecureContext === "boolean" && !window.isSecureContext) {
    return "insecure";
  }
  if (typeof Notification === "undefined") return "unsupported";
  return Notification.permission;
}

export async function requestDesktopPermission(): Promise<DesktopPermissionState> {
  if (isDesktopApp()) {
    const res = await requestDesktopNativePermission();
    setCachedNativePerm(res);
    return res;
  }
  const state = getDesktopPermissionState();
  if (state === "unsupported" || state === "insecure" || state === "granted" || state === "denied") {
    return state;
  }
  try {
    const res = await Notification.requestPermission();
    return res;
  } catch {
    return getDesktopPermissionState();
  }
}

export async function sendPreviewDesktopNotification(opts: {
  title: string;
  body: string;
  tag?: string;
  autoCloseMs?: number;
  kind?: "quota";
  onClick?: () => void;
}): Promise<boolean> {
  if (isDesktopApp()) {
    if (getDesktopPermissionState() !== "granted") return false;
    return sendDesktopNativeNotification({
      title: opts.title,
      body: opts.body,
      tag: opts.tag,
      kind: opts.kind,
      silent: true,
    });
  }
  if (getDesktopPermissionState() !== "granted" || typeof Notification === "undefined") {
    return false;
  }
  try {
    const n = new Notification(opts.title, {
      body: opts.body,
      tag: opts.tag,
      icon: getBrandIconSrc("favicon"),
      silent: true,
    });
    n.onclick = () => {
      window.focus();
      opts.onClick?.();
      n.close();
    };
    if (opts.autoCloseMs && opts.autoCloseMs > 0) {
      window.setTimeout(() => n.close(), opts.autoCloseMs);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Pure transition detector for topic updates.
 * Note: Initial snapshot loading and SSE reconnect full refreshes must NOT call this;
 * only live `topic_updated` SSE frames should pass through here.
 */
export function detectTopicAlert(
  prev: Topic | undefined,
  next: Topic,
  opts: DetectTopicOptions = {},
): DetectedAlert | null {
  if (next.archived || next.muted || isHiddenSubtopic(next)) return null;

  const topicTitle = getTopicDisplayTitle(next.title);
  const prevNote = (prev?.needsReplyNote || "").trim();
  const nextNote = (next.needsReplyNote || "").trim();
  const prevStatusNote = (prev?.statusNote || "").trim();
  const nextStatusNote = (next.statusNote || "").trim();

  const settledFromCrossTopicDM = Boolean(prev?.crossTopicDmWorking && !next.crossTopicDmWorking);

  // 1. Explicit @human ping or external `notify` event.
  // Fire immediately when `needsReplyNote` appears or changes (even while sibling agents are still running),
  // and do NOT re-fire when the topic subsequently settles into `needs_reply` with the same note.
  const noteAppearedOrChanged = nextNote !== "" && nextNote !== prevNote && nextNote !== (opts.lastPingNote || "");
  const enteredNeedsReplyWithoutNote =
    !settledFromCrossTopicDM &&
    next.status === "needs_reply" &&
    prev?.status !== "needs_reply" &&
    nextNote === "";

  if (noteAppearedOrChanged || enteredNeedsReplyWithoutNote) {
    const body = nextNote || nextStatusNote || tr("需要你回复或拍板", "Needs your reply or decision");
    const isExternal =
      nextStatusNote.startsWith("外部事件提醒：") || nextStatusNote.startsWith("External alert:");
    return {
      kind: "ping",
      topicId: next.id,
      title: isExternal ? tr(`外部提醒 · ${topicTitle}`, `External alert · ${topicTitle}`) : topicTitle,
      body,
      dedupeKey: `ping:${next.id}:${nextNote || nextStatusNote || next.updatedAt}`,
      tag: `clowder:topic:${next.id}`,
    };
  }

  // 2. Error / auth expiry.
  const enteredError =
    next.status === "error" &&
    prev?.status !== "error" &&
    !(settledFromCrossTopicDM && nextStatusNote === prevStatusNote);
  const errorChanged =
    next.status === "error" && nextStatusNote !== "" && nextStatusNote !== prevStatusNote;
  if (enteredError || errorChanged) {
    const body = nextStatusNote || tr("成员运行异常，点击查看详情", "Member error — click for details");
    const prefix = isAuthErrorText(body)
      ? isAccountIneligible(body)
        ? tr("需要验证账号", "Account verification required")
        : tr("需要重新登录", "Sign-in required")
      : tr("出错了", "Error");
    return {
      kind: "error",
      topicId: next.id,
      title: `${prefix} · ${topicTitle}`,
      body,
      dedupeKey: `error:${next.id}:${nextStatusNote || next.updatedAt}`,
      tag: `clowder:topic:${next.id}`,
    };
  }

  // 3. Background round completed (working -> idle).
  if (prev && prev.status === "working" && next.status === "idle") {
    if (settledFromCrossTopicDM || opts.suppressedStop || opts.suppressedDone) return null;
    if (nextStatusNote === "已暂停自动接力" || nextStatusNote === "Auto-handoff paused") return null;
    if (nextNote !== "") return null;
    return {
      kind: "done",
      topicId: next.id,
      title: tr(`已完成 · ${topicTitle}`, `Done · ${topicTitle}`),
      body: nextStatusNote || tr("话题内所有成员已回复完毕", "All members have finished replying"),
      dedupeKey: `done:${next.id}:${next.updatedAt || next.unreadCount}`,
      tag: `clowder:topic:${next.id}`,
    };
  }

  return null;
}

export function detectWorkAlert(work: Work, topicTitle?: string): DetectedAlert {
  const versionLabel = work.latestVersion > 0 ? `v${work.latestVersion}` : tr("新版本", "New version");
  const scopePrefix = topicTitle ? ` · ${topicTitle}` : "";
  return {
    kind: "work",
    topicId: work.topicId || "",
    workId: work.id,
    workVersion: work.latestVersion || undefined,
    title: tr(`新作品交稿${scopePrefix}`, `New work published${scopePrefix}`),
    body: tr(
      `${work.title || work.slug}（${versionLabel}）`,
      `${work.title || work.slug} (${versionLabel})`,
    ),
    dedupeKey: `work:${work.id}:v${work.latestVersion}`,
    tag: `clowder:work:${work.id}`,
  };
}

/**
 * Decides whether an alert should trigger desktop notification and/or sound
 * given user preferences and current viewport focus.
 */
export function evaluateAlertDelivery(
  alert: DetectedAlert,
  prefs: NotificationPrefs,
  focus: FocusContext,
  desktopPermission: DesktopPermissionState,
): { shouldDesktop: boolean; shouldSound: boolean; suppressedByFocus: boolean } {
  if (prefs.muted) {
    return { shouldDesktop: false, shouldSound: false, suppressedByFocus: false };
  }
  if (!prefs.events[alert.kind]) {
    return { shouldDesktop: false, shouldSound: false, suppressedByFocus: false };
  }

  const viewingTargetTopic =
    focus.windowFocused &&
    Boolean(alert.topicId) &&
    focus.viewedTopicId === alert.topicId;

  const suppressedByFocus = prefs.scope === "unfocused" && viewingTargetTopic;
  if (suppressedByFocus) {
    return { shouldDesktop: false, shouldSound: false, suppressedByFocus: true };
  }

  // Even in "always" mode, avoid showing a redundant OS popup right on top of the topic currently being read.
  const canDesktop = prefs.desktopEnabled && desktopPermission === "granted" && !viewingTargetTopic;
  const canSound = prefs.soundEnabled;

  return {
    shouldDesktop: canDesktop,
    shouldSound: canSound,
    suppressedByFocus: false,
  };
}

/**
 * Coalesces rapid `work -> done` transitions on the same topic so publishing a work
 * right before finishing doesn't beep twice. High-priority `ping` / `error` are never coalesced.
 */
export function shouldCoalesceTopicAlert(
  alert: DetectedAlert,
  recentTopicEvent: { kind: NotificationKind; at: number } | undefined,
  nowMs: number,
  windowMs = 8000,
): boolean {
  if (!recentTopicEvent || !alert.topicId) return false;
  if (nowMs - recentTopicEvent.at > windowMs) return false;
  if (alert.kind === "done" && (recentTopicEvent.kind === "work" || recentTopicEvent.kind === "ping")) {
    return true;
  }
  return false;
}

const VOLUME_GAINS: Record<SoundVolume, number> = {
  low: 0.2,
  medium: 0.45,
  high: 0.8,
};

let sharedAudioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
    sharedAudioCtx = new Ctor();
  }
  return sharedAudioCtx;
}

const alertBuffers = new Map<NotificationKind, AudioBuffer>();

async function loadAlertSound(ctx: AudioContext, kind: NotificationKind): Promise<AudioBuffer> {
  const cached = alertBuffers.get(kind);
  if (cached) return cached;
  const response = await fetch(new URL(`../assets/sounds/${kind}.wav`, import.meta.url));
  if (!response.ok) throw new Error(`Could not load ${kind} sound (${response.status})`);
  const buffer = await ctx.decodeAudioData(await response.arrayBuffer());
  alertBuffers.set(kind, buffer);
  return buffer;
}

/** Chimes end within 0.5s; the rest leaves room for Bluetooth output latency. */
const AUDIO_IDLE_RELEASE_MS = 1500;
let audioReleaseTimer: ReturnType<typeof setTimeout> | undefined;

/** An idle context must release the audio device so Bluetooth headsets can sleep. */
async function withAudioOutput(kind?: NotificationKind, volume: SoundVolume = "medium"): Promise<boolean> {
  const ctx = getAudioContext();
  if (!ctx) return false;
  // Decode before resuming so a slow load cannot race an earlier idle suspend.
  const buffer = kind && await loadAlertSound(ctx, kind);
  clearTimeout(audioReleaseTimer);
  // Resume even when state reads "running": an idle suspend() may still be in flight.
  await ctx.resume();
  clearTimeout(audioReleaseTimer);
  audioReleaseTimer = setTimeout(() => void ctx.suspend().catch(() => {}), AUDIO_IDLE_RELEASE_MS);
  if (buffer) {
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.value = VOLUME_GAINS[volume];
    source.connect(gain);
    gain.connect(ctx.destination);
    source.start();
  }
  return ctx.state === "running";
}

/** Silently unlocks Web Audio on the first user gesture so background alerts can play cleanly. */
export function installAudioUnlocker(): () => void {
  if (typeof window === "undefined") return () => {};
  let unlocked = false;
  const unlock = () => {
    if (unlocked) return;
    void withAudioOutput().then((running) => {
      unlocked = running;
    }).catch(() => {});
  };
  window.addEventListener("pointerdown", unlock, { passive: true });
  window.addEventListener("keydown", unlock, { passive: true });
  return () => {
    window.removeEventListener("pointerdown", unlock);
    window.removeEventListener("keydown", unlock);
  };
}

export function playAlertSound(kind: NotificationKind, volume: SoundVolume = "medium"): void {
  void withAudioOutput(kind, volume).catch(() => {});
}

/**
 * Coordinates multi-tab deduplication, per-topic coalescing, sound cooldowns,
 * and click-to-focus desktop notifications.
 */
export class NotificationDispatcher {
  private readonly recentKeys = new Map<string, number>();
  private readonly recentTopicAlerts = new Map<string, { kind: NotificationKind; at: number }>();
  private readonly lastSoundByGroup = new Map<"urgent" | "soft", number>();
  private readonly activePopups = new Map<string, Notification>();
  private readonly channel: BroadcastChannel | null;
  private readonly suppressedKeys = new Set<string>();
  private readonly onNavigate: (alert: DetectedAlert) => void;
  private readonly unsubscribeDesktopClicks: () => void;

  constructor(onNavigate: (alert: DetectedAlert) => void) {
    this.onNavigate = onNavigate;

    if (typeof BroadcastChannel !== "undefined") {
      this.channel = new BroadcastChannel(SYNC_CHANNEL_NAME);
      this.channel.onmessage = (ev: MessageEvent) => {
        const msg = ev.data as { type?: string; key?: string } | null;
        if (msg?.type === "suppress" && typeof msg.key === "string") {
          this.suppressedKeys.add(msg.key);
        }
      };
    } else {
      this.channel = null;
    }

    if (isDesktopApp()) {
      void refreshDesktopPermissionState();
      this.unsubscribeDesktopClicks = subscribeDesktopNotificationClicks((ev) => {
        if (ev.kind === "quota") return;
        const kind: NotificationKind =
          ev.kind === "error" || ev.kind === "done" || ev.kind === "work"
            ? ev.kind
            : ev.kind === "social"
              ? "done"
              : "ping";
        this.onNavigate({
          kind,
          topicId: ev.topicId || "",
          workId: ev.workId,
          workVersion: ev.workVersion,
          title: "",
          body: "",
          dedupeKey: "",
          tag: "",
        });
      });
    } else {
      this.unsubscribeDesktopClicks = () => {};
    }
  }

  destroy(): void {
    this.unsubscribeDesktopClicks();
    this.channel?.close();
    for (const popup of this.activePopups.values()) {
      try {
        popup.close();
      } catch {
        // ignore
      }
    }
    this.activePopups.clear();
  }

  /** Closes any open OS notification for a topic once the user switches to it. */
  clearTopicPopup(topicId: string): void {
    const tag = `clowder:topic:${topicId}`;
    if (isDesktopApp()) {
      void clearDesktopNativeNotification(tag);
      return;
    }
    const existing = this.activePopups.get(tag);
    if (existing) {
      try {
        existing.close();
      } catch {
        // ignore
      }
      this.activePopups.delete(tag);
    }
  }

  private showDesktopPopup(alert: DetectedAlert): void {
    if (isDesktopApp()) {
      if (getDesktopPermissionState() === "granted") {
        void sendDesktopNativeNotification({
          id: alert.tag || alert.dedupeKey, title: alert.title, body: alert.body, tag: alert.tag,
          silent: true, kind: alert.kind, topicId: alert.topicId, workId: alert.workId, workVersion: alert.workVersion,
        });
      }
      return;
    }
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    try {
      const n = new Notification(alert.title, {
        body: alert.body, tag: alert.tag, icon: getBrandIconSrc("favicon"), silent: true,
      });
      this.activePopups.set(alert.tag, n);
      n.onclick = () => { window.focus(); this.onNavigate(alert); n.close(); };
      n.onclose = () => { if (this.activePopups.get(alert.tag) === n) this.activePopups.delete(alert.tag); };
    } catch {
      // ignore browser notification failures
    }
  }

  dispatch(alert: DetectedAlert, prefs: NotificationPrefs, focus: FocusContext): void {
    const now = Date.now();
    this.pruneOldKeys(now);
    if (this.recentKeys.has(alert.dedupeKey)) return;
    this.recentKeys.set(alert.dedupeKey, now);

    const prevTopicAlert = alert.topicId ? this.recentTopicAlerts.get(alert.topicId) : undefined;
    if (shouldCoalesceTopicAlert(alert, prevTopicAlert, now)) return;

    const delivery = evaluateAlertDelivery(alert, prefs, focus, getDesktopPermissionState());
    if (delivery.suppressedByFocus) {
      this.suppressedKeys.add(alert.dedupeKey);
      this.channel?.postMessage({ type: "suppress", key: alert.dedupeKey });
      return;
    }
    if (!delivery.shouldDesktop && !delivery.shouldSound) return;
    if (this.suppressedKeys.has(alert.dedupeKey)) return;

    if (alert.topicId) this.recentTopicAlerts.set(alert.topicId, { kind: alert.kind, at: now });
    if (delivery.shouldSound) {
      const group: "urgent" | "soft" = alert.kind === "ping" || alert.kind === "error" ? "urgent" : "soft";
      const cooldown = group === "urgent" ? 900 : 2200;
      if (now - (this.lastSoundByGroup.get(group) ?? 0) >= cooldown) {
        this.lastSoundByGroup.set(group, now);
        playAlertSound(alert.kind, prefs.soundVolume);
      }
    }
    if (delivery.shouldDesktop) this.showDesktopPopup(alert);
  }

  private pruneOldKeys(now: number): void {
    for (const [k, at] of this.recentKeys) {
      if (now - at > 30_000) this.recentKeys.delete(k);
    }
    if (this.suppressedKeys.size > 60) {
      this.suppressedKeys.clear();
    }
  }
}

export function summarizeBrowserAttention(topics: Topic[]): {
  urgentCount: number;
  hasError: boolean;
} {
  let urgentCount = 0;
  let hasError = false;
  for (const t of topics) {
    if (t.archived || t.muted || isHiddenSubtopic(t)) continue;
    if (t.status === "needs_reply" || t.status === "error") {
      urgentCount++;
      if (t.status === "error") hasError = true;
    }
  }
  return { urgentCount, hasError };
}
