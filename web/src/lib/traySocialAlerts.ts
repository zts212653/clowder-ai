import type { FriendView } from "./api/friends.ts";
import type { CatGroupCat } from "./api/groups.ts";
import type { Locale, Topic } from "./api/topicsTypes.ts";
import {
  extractFriendDeviceIdFromFriendThreadTopic,
  isFriendThreadTopic,
} from "./friendPrivacy.ts";
import {
  extractHumanInitial,
  isRasterAvatarDataURL,
  parseHumanAvatar,
  type HumanAvatarTone,
} from "./humanAvatar.ts";
import { tr } from "./i18n.ts";
import { formatSocialConversationSubtitle, formatWeChatTime } from "./mobileFriends.ts";
import type { TrayFriendAlertStyle } from "./notifications.ts";
import type { SidebarSocialItem } from "./sidebarCatGroups.ts";
import { compareActivityTimestampsDesc, getTopicActivityTimestamp } from "./topicFilter.ts";
import { getTopicDisplayTitle } from "./topicTitle.ts";

export interface DesktopTraySocialItem {
  topicId: string;
  name: string;
  preview: string;
  time: string;
  unread: number;
  kind: "friend" | "group" | "device";
  iconPng?: string;
}

export interface DesktopTraySocialPayload {
  mode: "avatar" | "dot" | "off";
  hidePreview: boolean;
  dark: boolean;
  totalUnread: number;
  flashKey?: string;
  items?: DesktopTraySocialItem[];
}

export const DEVICE_TOPIC_EXTERNAL_KEY_PREFIX = "clowder:device:";
const MAX_TRAY_SOCIAL_ITEMS = 8;
const TRAY_AVATAR_CACHE_LIMIT = 64;
const TRAY_AVATAR_CANVAS_PX = 64;

export function isOwnedDeviceTopic(topic: Pick<Topic, "externalKey"> | null | undefined): boolean {
  const key = topic?.externalKey?.trim() ?? "";
  return key.startsWith(DEVICE_TOPIC_EXTERNAL_KEY_PREFIX) || key.startsWith("device:");
}

export type TrayAvatarCellSpec =
  | { kind: "image"; src: string }
  | { kind: "emoji"; emoji: string }
  | { kind: "mono"; initial: string; tone: HumanAvatarTone | "theme"; color?: string };

export type TrayAvatarSpec =
  | { kind: "image"; key: string; src: string }
  | { kind: "emoji"; key: string; emoji: string }
  | { kind: "mono"; key: string; initial: string; tone: HumanAvatarTone | "theme" }
  | { kind: "group"; key: string; cells: TrayAvatarCellSpec[] }
  | { kind: "device"; key: string; initial: string };

export interface TraySocialAlertDraft {
  topicId: string;
  name: string;
  preview: string;
  time: string;
  unread: number;
  kind: "friend" | "group" | "device";
  activityAt: string;
  avatar: TrayAvatarSpec;
}

export interface TraySocialAlertBuildResult {
  items: TraySocialAlertDraft[];
  totalUnread: number;
  topicIds: Set<string>;
}

function resolveHumanAvatarSpec(avatar: string | undefined, name: string, fallback: string): TrayAvatarSpec {
  const parsed = parseHumanAvatar(avatar, name, fallback);
  if (parsed.kind === "image") {
    return { kind: "image", key: `img:${parsed.src.length}:${parsed.src.slice(0, 64)}:${parsed.src.slice(-24)}`, src: parsed.src };
  }
  if (parsed.kind === "emoji") {
    return { kind: "emoji", key: `em:${parsed.emoji}`, emoji: parsed.emoji };
  }
  return { kind: "mono", key: `mo:${parsed.tone}:${parsed.initial}`, initial: parsed.initial, tone: parsed.tone };
}

function resolveGroupCatCell(
  cat: CatGroupCat,
  presetAvatarByAdapter?: ReadonlyMap<string, string>,
): TrayAvatarCellSpec {
  const raw = (cat.avatar ?? "").trim();
  if (
    isRasterAvatarDataURL(raw) ||
    raw.startsWith("/") ||
    raw.startsWith("http://") ||
    raw.startsWith("https://")
  ) {
    return { kind: "image", src: raw };
  }
  if (raw.startsWith("emoji:")) {
    const emoji = raw.slice(6).trim();
    if (emoji) return { kind: "emoji", emoji };
  }
  if (!raw && cat.adapter && presetAvatarByAdapter) {
    const presetSrc = presetAvatarByAdapter.get(cat.adapter);
    if (presetSrc) return { kind: "image", src: presetSrc };
  }
  const initial = extractHumanInitial(cat.name || cat.id, "C");
  return { kind: "mono", initial, tone: "blue", color: cat.color || "#3186FF" };
}

function resolveGroupAvatarSpec(
  cats: readonly CatGroupCat[],
  groupName: string,
  presetAvatarByAdapter?: ReadonlyMap<string, string>,
): TrayAvatarSpec {
  const picked = cats.slice(0, 4);
  if (picked.length === 0) {
    return resolveHumanAvatarSpec("", groupName, "G");
  }
  const cells = picked.map((c) => resolveGroupCatCell(c, presetAvatarByAdapter));
  if (cells.length === 1) {
    const only = cells[0];
    if (only.kind === "image") {
      return { kind: "image", key: `img:${only.src.length}:${only.src.slice(0, 64)}:${only.src.slice(-24)}`, src: only.src };
    }
    if (only.kind === "emoji") {
      return { kind: "emoji", key: `em:${only.emoji}`, emoji: only.emoji };
    }
    return { kind: "mono", key: `mo:${only.tone}:${only.initial}`, initial: only.initial, tone: only.tone };
  }
  const cellKeys = cells.map((c) =>
    c.kind === "image"
      ? `i:${c.src.length}:${c.src.slice(0, 32)}:${c.src.slice(-12)}`
      : c.kind === "emoji"
        ? `e:${c.emoji}`
        : `m:${c.initial}:${c.color ?? c.tone}`,
  );
  return { kind: "group", key: `grp:${cellKeys.join("|")}`, cells };
}

function formatDeviceOrThreadPreview(
  tp: Topic,
  displayName: string,
  L: (zh: string, en: string) => string,
): string {
  const preview = (tp.lastMessagePreview ?? "").trim();
  const sender = (tp.lastMessageSender ?? "").trim();
  const sep = L("：", ": ");
  if (preview) {
    return sender && sender !== displayName.trim() ? `${sender}${sep}${preview}` : preview;
  }
  const note = (tp.needsReplyNote || tp.statusNote || "").trim();
  if (note) return note;
  return L("有新消息", "New message");
}

/**
 * Collects unread friend, cat-group, friend-thread, and owned-device chats for
 * the desktop tray avatar alert and hover popover, sorted strictly by recency
 * so the most recent sender appears on the tray icon.
 */
export function buildTraySocialAlertDrafts(args: {
  socialItems: readonly SidebarSocialItem[];
  topics: readonly Topic[];
  friendsByDeviceId?: ReadonlyMap<string, FriendView>;
  activeViewedTopicId?: string | null;
  resolvedLocale: Locale;
  presetAvatarByAdapter?: ReadonlyMap<string, string>;
  nowMs?: number;
}): TraySocialAlertBuildResult {
  const {
    socialItems,
    topics,
    friendsByDeviceId,
    activeViewedTopicId = null,
    resolvedLocale,
    presetAvatarByAdapter,
    nowMs = Date.now(),
  } = args;
  const L = (zh: string, en: string) => tr(zh, en, resolvedLocale);

  const drafts: TraySocialAlertDraft[] = [];
  const topicIds = new Set<string>();

  for (const item of socialItems) {
    if (!item.topicId || item.muted || item.topic?.archived) continue;
    // Only count genuine unread messages — pending approvals stay on the numeric badge.
    if (item.unread <= 0 || topicIds.has(item.topicId)) continue;
    topicIds.add(item.topicId);

    const isDirect = item.kind === "friend" || Boolean(item.isDirect);
    const avatar: TrayAvatarSpec =
      isDirect || !item.group
        ? resolveHumanAvatarSpec(item.friend?.avatar || item.peerAvatar, item.friend?.name || item.name, "?")
        : resolveGroupAvatarSpec(
            item.group.members.flatMap((m) => m.cats),
            item.name,
            presetAvatarByAdapter,
          );
    drafts.push({
      topicId: item.topicId,
      name: item.name,
      preview: formatSocialConversationSubtitle(item, L),
      time: formatWeChatTime(item.activityAt, resolvedLocale, nowMs),
      unread: item.unread,
      kind: isDirect ? "friend" : "group",
      activityAt: item.activityAt,
      avatar,
    });
  }

  for (const tp of topics) {
    if (tp.archived || tp.muted || topicIds.has(tp.id)) continue;
    const isDevice = isOwnedDeviceTopic(tp);
    const isThread = isFriendThreadTopic(tp);
    if (!isDevice && !isThread) continue;
    if (activeViewedTopicId && tp.id === activeViewedTopicId) continue;
    const unreadCount = tp.unreadCount ?? 0;
    if (unreadCount <= 0) continue;

    topicIds.add(tp.id);
    const activityAt = getTopicActivityTimestamp(tp);
    if (isThread) {
      const deviceId = extractFriendDeviceIdFromFriendThreadTopic(tp);
      const friend = deviceId ? friendsByDeviceId?.get(deviceId) : undefined;
      const name = friend?.name?.trim() || getTopicDisplayTitle(tp.title);
      drafts.push({
        topicId: tp.id,
        name,
        preview: formatDeviceOrThreadPreview(tp, name, L),
        time: formatWeChatTime(activityAt, resolvedLocale, nowMs),
        unread: unreadCount,
        kind: "friend",
        activityAt,
        avatar: resolveHumanAvatarSpec(friend?.avatar, name, "?"),
      });
    } else {
      const name = getTopicDisplayTitle(tp.title);
      drafts.push({
        topicId: tp.id,
        name,
        preview: formatDeviceOrThreadPreview(tp, name, L),
        time: formatWeChatTime(activityAt, resolvedLocale, nowMs),
        unread: unreadCount,
        kind: "device",
        activityAt,
        avatar: { kind: "device", key: `dev:${extractHumanInitial(name, "D")}`, initial: extractHumanInitial(name, "D") },
      });
    }
  }

  drafts.sort((a, b) => {
    const timeCmp = compareActivityTimestampsDesc(a.activityAt, b.activityAt);
    if (timeCmp !== 0) return timeCmp;
    return a.topicId.localeCompare(b.topicId);
  });

  let totalUnread = 0;
  for (const d of drafts) totalUnread += d.unread;

  // Keep the full unread list so flash tracking sees conversations beyond the 8-row popover window.
  return {
    items: drafts,
    totalUnread,
    topicIds,
  };
}

export interface TraySocialFlashTracker {
  initialized: boolean;
  seq: number;
  lastKey: string;
  byTopic: Map<string, { unread: number; activityAt: string }>;
}

export function createTraySocialFlashTracker(): TraySocialFlashTracker {
  return {
    initialized: false,
    seq: 0,
    lastKey: "",
    byTopic: new Map(),
  };
}

export interface AdvanceTrayFlashOptions {
  /** False before the initial topic snapshot finishes loading so startup unread never flashes. */
  ready?: boolean;
  /** False when muted or alerts disabled: keeps tracking baseline without flashing. */
  allowFlash?: boolean;
}

/**
 * Advances flashKey only when an unread social conversation genuinely arrives or grows
 * after the initial snapshot — reading/clearing items, muting, or overflow promotion
 * beyond the 8-item popover window will not spuriously trigger a flash.
 */
export function advanceTraySocialFlashKey(
  tracker: TraySocialFlashTracker,
  allItems: readonly Pick<TraySocialAlertDraft, "topicId" | "unread" | "activityAt">[],
  opts: AdvanceTrayFlashOptions = {},
): string {
  const ready = opts.ready !== false;
  const allowFlash = opts.allowFlash !== false;
  if (!ready) {
    return tracker.lastKey;
  }

  const nextMap = new Map<string, { unread: number; activityAt: string }>();
  let hasNewIncoming = false;

  for (const it of allItems) {
    nextMap.set(it.topicId, { unread: it.unread, activityAt: it.activityAt });
    if (!tracker.initialized) continue;
    const prev = tracker.byTopic.get(it.topicId);
    if (!prev || it.unread > prev.unread) {
      hasNewIncoming = true;
    } else if (it.activityAt && prev.activityAt && it.activityAt !== prev.activityAt) {
      const nextTs = Date.parse(it.activityAt);
      const prevTs = Date.parse(prev.activityAt);
      if (!Number.isNaN(nextTs) && (Number.isNaN(prevTs) || nextTs > prevTs)) {
        hasNewIncoming = true;
      }
    }
  }

  tracker.byTopic = nextMap;
  if (!tracker.initialized) {
    tracker.initialized = true;
    return tracker.lastKey;
  }
  if (allItems.length === 0) {
    tracker.lastKey = "";
    return "";
  }
  if (hasNewIncoming && allowFlash) {
    tracker.seq += 1;
    tracker.lastKey = `${tracker.seq}:${allItems[0].topicId}:${allItems[0].unread}`;
  }
  return tracker.lastKey;
}

const LIGHT_TONE_PALETTE: Record<HumanAvatarTone | "theme", { bg: string; fg: string }> = {
  theme: { bg: "#f8eedc", fg: "#8b5b1d" },
  blue: { bg: "#e6effa", fg: "#295994" },
  sage: { bg: "#e7f2ea", fg: "#2f6443" },
  amber: { bg: "#f8eedc", fg: "#8b5b1d" },
  rose: { bg: "#f8e8ec", fg: "#933c53" },
  violet: { bg: "#eeeaf7", fg: "#54428a" },
  teal: { bg: "#e4f2f2", fg: "#236268" },
  terracotta: { bg: "#f6eae3", fg: "#8d4930" },
  slate: { bg: "#eaedf1", fg: "#3f4a59" },
};

const DARK_TONE_PALETTE: Record<HumanAvatarTone | "theme", { bg: string; fg: string }> = {
  theme: { bg: "#352b1d", fg: "#e2be82" },
  blue: { bg: "#1f2e40", fg: "#96c0f5" },
  sage: { bg: "#1f3127", fg: "#98cfa9" },
  amber: { bg: "#352b1d", fg: "#e2be82" },
  rose: { bg: "#372329", fg: "#e8a4b5" },
  violet: { bg: "#292438", fg: "#bdb0ea" },
  teal: { bg: "#1b3033", fg: "#8ecfd4" },
  terracotta: { bg: "#38251e", fg: "#e8aa93" },
  slate: { bg: "#262c35", fg: "#b8c2d1" },
};

const renderedAvatarCache = new Map<string, string>();
const loadedImageCache = new Map<string, Promise<HTMLImageElement | null>>();

function loadCanvasImage(src: string): Promise<HTMLImageElement | null> {
  const existing = loadedImageCache.get(src);
  if (existing) return existing;
  if (typeof Image === "undefined") return Promise.resolve(null);
  const promise = new Promise<HTMLImageElement | null>((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => {
      loadedImageCache.delete(src);
      resolve(null);
    };
    img.src = src;
  });
  if (loadedImageCache.size >= TRAY_AVATAR_CACHE_LIMIT) {
    const oldest = loadedImageCache.keys().next().value;
    if (oldest) loadedImageCache.delete(oldest);
  }
  loadedImageCache.set(src, promise);
  return promise;
}

function drawCoverImage(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
): void {
  const iw = img.naturalWidth || img.width;
  const ih = img.naturalHeight || img.height;
  if (iw <= 0 || ih <= 0) return;
  const scale = Math.max(dw / iw, dh / ih);
  const sw = dw / scale;
  const sh = dh / scale;
  const sx = (iw - sw) / 2;
  const sy = (ih - sh) / 2;
  ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh);
}

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function drawMonoCell(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  initial: string,
  tone: HumanAvatarTone | "theme",
  dark: boolean,
  customColor?: string,
): void {
  const pal = (dark ? DARK_TONE_PALETTE : LIGHT_TONE_PALETTE)[tone] ?? LIGHT_TONE_PALETTE.theme;
  ctx.fillStyle = customColor ? `${customColor}24` : pal.bg;
  ctx.fillRect(x, y, size, size);
  ctx.fillStyle = customColor || pal.fg;
  ctx.font = `600 ${Math.round(size * 0.48)}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", "Noto Sans SC", "DengXian", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(initial, x + size / 2, y + size / 2 + size * 0.03);
}

export async function renderTrayAvatarPNG(spec: TrayAvatarSpec, dark: boolean): Promise<string> {
  if (typeof document === "undefined") return "";
  const cacheKey = `${spec.key}:${dark ? "d" : "l"}`;
  const cached = renderedAvatarCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const canvas = document.createElement("canvas");
  canvas.width = TRAY_AVATAR_CANVAS_PX;
  canvas.height = TRAY_AVATAR_CANVAS_PX;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";

  const S = TRAY_AVATAR_CANVAS_PX;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  if (spec.kind === "image") {
    const img = await loadCanvasImage(spec.src);
    if (img) {
      drawCoverImage(ctx, img, 0, 0, S, S);
    } else {
      drawMonoCell(ctx, 0, 0, S, "?", "theme", dark);
    }
  } else if (spec.kind === "emoji") {
    ctx.fillStyle = dark ? "#2a2e35" : "#eef3f7";
    ctx.fillRect(0, 0, S, S);
    ctx.font = `${Math.round(S * 0.56)}px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(spec.emoji, S / 2, S / 2 + 2);
  } else if (spec.kind === "mono") {
    drawMonoCell(ctx, 0, 0, S, spec.initial, spec.tone, dark);
  } else if (spec.kind === "device") {
    ctx.fillStyle = dark ? "#1e2e40" : "#e3effa";
    ctx.fillRect(0, 0, S, S);
    ctx.strokeStyle = dark ? "#8ec0f8" : "#2563ab";
    ctx.lineWidth = 4;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    traceRoundedRect(ctx, 14, 16, 36, 24, 5);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(9, 46);
    ctx.lineTo(55, 46);
    ctx.stroke();
  } else if (spec.kind === "group") {
    ctx.fillStyle = dark ? "#263138" : "#deebef";
    ctx.fillRect(0, 0, S, S);
    const pad = 4;
    const gap = 3;
    const cellSize = (S - pad * 2 - gap) / 2;
    const loaded = await Promise.all(
      spec.cells.map((cell) => (cell.kind === "image" ? loadCanvasImage(cell.src) : Promise.resolve(null))),
    );
    for (let i = 0; i < spec.cells.length && i < 4; i++) {
      const col = i % 2;
      const row = Math.floor(i / 2);
      const cx = pad + col * (cellSize + gap);
      const cy = pad + row * (cellSize + gap);
      const cell = spec.cells[i];
      ctx.save();
      traceRoundedRect(ctx, cx, cy, cellSize, cellSize, 6);
      ctx.clip();
      if (cell.kind === "image" && loaded[i]) {
        drawCoverImage(ctx, loaded[i]!, cx, cy, cellSize, cellSize);
      } else if (cell.kind === "emoji") {
        ctx.fillStyle = dark ? "#2f363d" : "#ffffff";
        ctx.fillRect(cx, cy, cellSize, cellSize);
        ctx.font = `${Math.round(cellSize * 0.58)}px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(cell.emoji, cx + cellSize / 2, cy + cellSize / 2 + 1);
      } else {
        const init = cell.kind === "mono" ? cell.initial : "C";
        const tone = cell.kind === "mono" ? cell.tone : "blue";
        const color = cell.kind === "mono" ? cell.color : undefined;
        drawMonoCell(ctx, cx, cy, cellSize, init, tone, dark, color);
      }
      ctx.restore();
    }
  }

  let base64 = "";
  try {
    const dataUrl = canvas.toDataURL("image/png");
    const comma = dataUrl.indexOf(",");
    if (comma > 0) base64 = dataUrl.slice(comma + 1);
  } catch {
    base64 = "";
  }
  if (base64) {
    if (renderedAvatarCache.size >= TRAY_AVATAR_CACHE_LIMIT) {
      const oldest = renderedAvatarCache.keys().next().value;
      if (oldest) renderedAvatarCache.delete(oldest);
    }
    renderedAvatarCache.set(cacheKey, base64);
  }
  return base64;
}

export async function buildDesktopTraySocialPayload(args: {
  mode: TrayFriendAlertStyle;
  hidePreview: boolean;
  dark: boolean;
  drafts: readonly TraySocialAlertDraft[];
  totalUnread: number;
  flashKey: string;
}): Promise<DesktopTraySocialPayload> {
  const { mode, hidePreview, dark, drafts, totalUnread, flashKey } = args;
  if (mode === "off" || drafts.length === 0) {
    return { mode, hidePreview, dark, totalUnread: 0, items: [] };
  }
  const visible = drafts.slice(0, MAX_TRAY_SOCIAL_ITEMS);
  const icons = await Promise.all(visible.map((d) => renderTrayAvatarPNG(d.avatar, dark)));
  const items: DesktopTraySocialItem[] = visible.map((d, idx) => ({
    topicId: d.topicId,
    name: d.name,
    preview: d.preview,
    time: d.time,
    unread: d.unread,
    kind: d.kind,
    iconPng: icons[idx] || undefined,
  }));
  return {
    mode,
    hidePreview,
    dark,
    totalUnread,
    flashKey: flashKey || undefined,
    items,
  };
}
