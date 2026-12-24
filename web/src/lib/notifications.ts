import type { Topic, Work } from "./api";
import { isAuthErrorText } from "./authError.ts";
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
export type DesktopPermissionState = "granted" | "denied" | "default" | "unsupported" | "insecure";

export interface NotificationPrefs {
  /** Quick mute toggle (silences both desktop notifications and sounds). */
  muted: boolean;
  /** Whether browser desktop notifications are enabled (requires browser permission). */
  desktopBadgeEnabled: boolean;
  desktopEnabled: boolean;
  /** Whether synthesized audio cues are enabled. */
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
  /** Previously emitted ping note for this topic, to prevent duplicate ping when settling from working -> needs_reply. */
  lastPingNote?: string;
}

export const NOTIFICATION_PREFS_KEY = "clowder-notifications-v1";
const CLAIM_STORAGE_KEY = "clowder-notify-claims-v1";
const SYNC_CHANNEL_NAME = "clowder-notify-sync-v1";

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  muted: false,
  desktopBadgeEnabled: true,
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

  return {
    muted: typeof obj.muted === "boolean" ? obj.muted : DEFAULT_NOTIFICATION_PREFS.muted,
    desktopBadgeEnabled: obj.desktopBadgeEnabled !== false,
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
}): Promise<boolean> {
  if (isDesktopApp()) {
    if (getDesktopPermissionState() !== "granted") return false;
    return sendDesktopNativeNotification({
      title: opts.title,
      body: opts.body,
      tag: opts.tag,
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
      icon: "/favicon-32x32.png",
      silent: true,
    });
    n.onclick = () => {
      window.focus();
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
  if (next.archived) return null;

  const topicTitle = getTopicDisplayTitle(next.title);
  const prevNote = (prev?.needsReplyNote || "").trim();
  const nextNote = (next.needsReplyNote || "").trim();
  const prevStatusNote = (prev?.statusNote || "").trim();
  const nextStatusNote = (next.statusNote || "").trim();

  // 1. Explicit @human ping or external `notify` event.
  // Fire immediately when `needsReplyNote` appears or changes (even while sibling agents are still running),
  // and do NOT re-fire when the topic subsequently settles into `needs_reply` with the same note.
  const noteAppearedOrChanged = nextNote !== "" && nextNote !== prevNote && nextNote !== (opts.lastPingNote || "");
  const enteredNeedsReplyWithoutNote =
    next.status === "needs_reply" && prev?.status !== "needs_reply" && nextNote === "";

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
  const enteredError = next.status === "error" && prev?.status !== "error";
  const errorChanged =
    next.status === "error" && nextStatusNote !== "" && nextStatusNote !== prevStatusNote;
  if (enteredError || errorChanged) {
    const body = nextStatusNote || tr("成员运行异常，点击查看详情", "Member error — click for details");
    const prefix = isAuthErrorText(body)
      ? tr("需要重新登录", "Sign-in required")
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
    if (opts.suppressedStop) return null;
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
  low: 0.08,
  medium: 0.18,
  high: 0.32,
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

/** Silently unlocks Web Audio on the first user gesture so background alerts can play cleanly. */
export function installAudioUnlocker(): () => void {
  if (typeof window === "undefined") return () => {};
  let unlocked = false;
  const unlock = () => {
    if (unlocked) return;
    const ctx = getAudioContext();
    if (!ctx) return;
    if (ctx.state === "suspended") {
      void ctx.resume().then(() => {
        unlocked = ctx.state === "running";
      }).catch(() => {});
    } else if (ctx.state === "running") {
      unlocked = true;
    }
  };
  window.addEventListener("pointerdown", unlock, { passive: true });
  window.addEventListener("keydown", unlock, { passive: true });
  return () => {
    window.removeEventListener("pointerdown", unlock);
    window.removeEventListener("keydown", unlock);
  };
}

function scheduleTone(
  ctx: AudioContext,
  freq: number,
  startAt: number,
  duration: number,
  peakGain: number,
  type: OscillatorType = "sine",
): void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, startAt);

  gain.gain.setValueAtTime(0.0001, startAt);
  gain.gain.linearRampToValueAtTime(peakGain, startAt + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(startAt);
  osc.stop(startAt + duration + 0.02);
}

export function playAlertSound(kind: NotificationKind, volume: SoundVolume = "medium"): void {
  const ctx = getAudioContext();
  if (!ctx) return;

  const fire = () => {
    const t = ctx.currentTime + 0.01;
    const base = VOLUME_GAINS[volume] ?? VOLUME_GAINS.medium;

    switch (kind) {
      case "ping":
        // Bright, calm rising fourth (E5 -> A5) with soft harmonic shimmer.
        scheduleTone(ctx, 659.25, t, 0.2, base * 0.9, "sine");
        scheduleTone(ctx, 1318.5, t, 0.14, base * 0.18, "sine");
        scheduleTone(ctx, 880.0, t + 0.11, 0.28, base, "sine");
        scheduleTone(ctx, 1760.0, t + 0.11, 0.18, base * 0.15, "sine");
        break;
      case "error":
        // Subtle descending muted chime (D4 -> B3) so failures feel distinct immediately.
        scheduleTone(ctx, 293.66, t, 0.19, base * 0.85, "triangle");
        scheduleTone(ctx, 246.94, t + 0.13, 0.28, base * 0.9, "triangle");
        break;
      case "done":
        // Quiet, warm soft-chord landing (C5 + subtle G5).
        scheduleTone(ctx, 523.25, t, 0.25, base * 0.72, "sine");
        scheduleTone(ctx, 783.99, t + 0.015, 0.22, base * 0.28, "sine");
        break;
      case "work":
        // Light, airy two-note chime (G5 -> C6).
        scheduleTone(ctx, 783.99, t, 0.16, base * 0.65, "sine");
        scheduleTone(ctx, 1046.5, t + 0.085, 0.24, base * 0.72, "sine");
        break;
    }
  };

  if (ctx.state === "suspended") {
    void ctx.resume().then(fire).catch(() => {});
  } else {
    fire();
  }
}

interface ClaimRecord {
  key: string;
  tabId: string;
  at: number;
  suppressed?: boolean;
}

function readClaims(now: number): ClaimRecord[] {
  try {
    const raw = localStorage.getItem(CLAIM_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is ClaimRecord =>
        Boolean(x) &&
        typeof x.key === "string" &&
        typeof x.tabId === "string" &&
        typeof x.at === "number" &&
        now - x.at < 30_000,
    );
  } catch {
    return [];
  }
}

function writeClaims(claims: ClaimRecord[]): void {
  try {
    localStorage.setItem(CLAIM_STORAGE_KEY, JSON.stringify(claims.slice(-40)));
  } catch {
    // ignore storage errors
  }
}

/**
 * Coordinates multi-tab deduplication, per-topic coalescing, sound cooldowns,
 * and click-to-focus desktop notifications.
 */
export class NotificationDispatcher {
  private readonly tabId: string;
  private readonly recentKeys = new Map<string, number>();
  private readonly recentTopicAlerts = new Map<string, { kind: NotificationKind; at: number }>();
  private readonly lastSoundByGroup = new Map<"urgent" | "soft", number>();
  private readonly activePopups = new Map<string, Notification>();
  private readonly channel: BroadcastChannel | null;
  private readonly suppressedKeys = new Set<string>();
  private readonly onNavigate: (alert: DetectedAlert) => void;
  private readonly unsubscribeDesktopClicks: () => void;

  constructor(onNavigate: (alert: DetectedAlert) => void) {
    this.tabId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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
        const kind: NotificationKind =
          ev.kind === "error" || ev.kind === "done" || ev.kind === "work" ? ev.kind : "ping";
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
        body: alert.body, tag: alert.tag, icon: "/favicon-32x32.png", silent: true,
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
      const claims = readClaims(now).filter((c) => c.key !== alert.dedupeKey);
      claims.push({ key: alert.dedupeKey, tabId: this.tabId, at: now, suppressed: true });
      writeClaims(claims);
      return;
    }
    if (!delivery.shouldDesktop && !delivery.shouldSound) return;
    if (readClaims(now).some((c) => c.key === alert.dedupeKey)) return;

    const nextClaims = readClaims(now);
    nextClaims.push({ key: alert.dedupeKey, tabId: this.tabId, at: now });
    writeClaims(nextClaims);

    window.setTimeout(() => {
      if (this.suppressedKeys.has(alert.dedupeKey)) return;
      const latest = readClaims(Date.now()).filter((c) => c.key === alert.dedupeKey);
      if (latest.some((c) => c.suppressed)) return;
      if (latest[0] && latest[0].tabId !== this.tabId) return;

      const fireTime = Date.now();
      if (alert.topicId) this.recentTopicAlerts.set(alert.topicId, { kind: alert.kind, at: fireTime });
      if (delivery.shouldSound) {
        const group: "urgent" | "soft" = alert.kind === "ping" || alert.kind === "error" ? "urgent" : "soft";
        const cooldown = group === "urgent" ? 900 : 2200;
        if (fireTime - (this.lastSoundByGroup.get(group) ?? 0) >= cooldown) {
          this.lastSoundByGroup.set(group, fireTime);
          playAlertSound(alert.kind, prefs.soundVolume);
        }
      }
      if (delivery.shouldDesktop) this.showDesktopPopup(alert);
    }, 45);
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

let baseFaviconHref: string | null = null;
let cachedFaviconImage: HTMLImageElement | null = null;
let lastBadgeKey = "";

function findPrimaryFaviconLink(): HTMLLinkElement | null {
  if (typeof document === "undefined") return null;
  return (
    document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/png"]') ??
    document.querySelector<HTMLLinkElement>('link[rel="icon"]')
  );
}

export function summarizeBrowserAttention(topics: Topic[]): {
  urgentCount: number;
  hasError: boolean;
} {
  let urgentCount = 0;
  let hasError = false;
  for (const t of topics) {
    if (t.archived) continue;
    if (t.status === "needs_reply" || t.status === "error") {
      urgentCount++;
      if (t.status === "error") hasError = true;
    }
  }
  return { urgentCount, hasError };
}

export function resetBrowserAttentionBadgeForTest(): void {
  baseFaviconHref = null;
  cachedFaviconImage = null;
  lastBadgeKey = "";
}

/**
 * Overlays a restrained status dot on the browser favicon whenever there are
 * urgent topics awaiting reply or in error.
 *
 * Intentionally does NOT write `document.title`; window/tab title formatting
 * has a single source of truth in `useDesktopWindowAndBadges` via
 * `formatDocumentTitleWithBadge`.
 */
export function updateBrowserAttentionBadge(
  urgentCount: number,
  hasError: boolean,
): void {
  if (typeof document === "undefined") return;

  const badgeKey = urgentCount > 0 ? (hasError ? "error" : "needs_reply") : "clean";
  if (badgeKey === lastBadgeKey) return;
  lastBadgeKey = badgeKey;

  const link = findPrimaryFaviconLink();
  if (!link) return;
  if (baseFaviconHref === null) {
    baseFaviconHref = link.getAttribute("href") || "/favicon-32x32.png";
  }
  if (badgeKey === "clean") {
    link.href = baseFaviconHref;
    return;
  }

  const drawBadge = (img: HTMLImageElement) => {
    try {
      const size = 32;
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(img, 0, 0, size, size);
      // Outer subtle white ring for crisp contrast on both light and dark browser tab bars.
      ctx.beginPath();
      ctx.arc(24.5, 7.5, 6.8, 0, Math.PI * 2);
      ctx.fillStyle = "#ffffff";
      ctx.fill();
      // Inner status dot matching STATUS_META colors.
      ctx.beginPath();
      ctx.arc(24.5, 7.5, 5.2, 0, Math.PI * 2);
      ctx.fillStyle = hasError ? "#d94343" : "#c47f17";
      ctx.fill();
      if (lastBadgeKey === badgeKey) {
        link.href = canvas.toDataURL("image/png");
      }
    } catch {
      // ignore canvas errors
    }
  };

  if (cachedFaviconImage && cachedFaviconImage.complete && cachedFaviconImage.naturalWidth > 0) {
    drawBadge(cachedFaviconImage);
    return;
  }
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.onload = () => {
    cachedFaviconImage = img;
    drawBadge(img);
  };
  img.src = baseFaviconHref;
}
