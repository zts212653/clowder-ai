import { createContext, useContext } from "react";
import type { Locale, LocalePref } from "./api";

export const LOCALE_STORAGE_PREFIX = "clowder-locale";

let currentActiveLocale: Locale = "zh-CN";

export function getActiveLocale(): Locale {
  return currentActiveLocale;
}

export function setActiveLocale(loc: Locale): void {
  currentActiveLocale = loc;
}

/**
 * Picks zh or en based on the active resolved locale (or an explicit override).
 * Intended for non-React utility modules (`web/src/lib/*.ts`) and module-level helpers.
 */
export function tr<T = string>(zh: T, en: T, locale: Locale = currentActiveLocale): T {
  return locale === "en" ? en : zh;
}

export function formatLocaleTag(locale: Locale = currentActiveLocale): string {
  return locale === "en" ? "en-US" : "zh-CN";
}

export function detectBrowserLocale(): Locale {
  if (typeof navigator === "undefined") return "zh-CN";
  const lang = (navigator.language || "").trim().toLowerCase();
  return lang.startsWith("zh") ? "zh-CN" : "en";
}

export function normalizeLocalePref(raw: unknown): LocalePref {
  if (raw === "auto" || raw === "zh-CN" || raw === "en") return raw;
  return "zh-CN";
}

export function normalizeResolvedLocale(raw: unknown, fallback: Locale = "zh-CN"): Locale {
  if (raw === "zh-CN" || raw === "en") return raw;
  return fallback;
}

function storageKeyForHost(hostKey: string): string {
  const clean = (hostKey || "local").trim();
  return clean === "local" ? LOCALE_STORAGE_PREFIX : `${LOCALE_STORAGE_PREFIX}:${clean}`;
}

export function readCachedLocale(hostKey = "local"): {
  locale: LocalePref;
  resolvedLocale: Locale;
} {
  const fallbackResolved = hostKey === "local" ? "zh-CN" : detectBrowserLocale();
  if (typeof window === "undefined") {
    return { locale: "zh-CN", resolvedLocale: fallbackResolved };
  }
  try {
    const raw = localStorage.getItem(storageKeyForHost(hostKey));
    if (!raw) {
      return { locale: "zh-CN", resolvedLocale: fallbackResolved };
    }
    const parsed = JSON.parse(raw) as { locale?: unknown; resolvedLocale?: unknown };
    return {
      locale: normalizeLocalePref(parsed.locale),
      resolvedLocale: normalizeResolvedLocale(parsed.resolvedLocale, fallbackResolved),
    };
  } catch {
    return { locale: "zh-CN", resolvedLocale: fallbackResolved };
  }
}

export function writeCachedLocale(
  locale: LocalePref,
  resolvedLocale: Locale,
  hostKey = "local",
): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(
      storageKeyForHost(hostKey),
      JSON.stringify({ locale, resolvedLocale }),
    );
  } catch {
    // ignore storage errors
  }
}

export function syncDocumentLang(resolvedLocale: Locale): void {
  currentActiveLocale = resolvedLocale;
  if (typeof document === "undefined") return;
  document.documentElement.lang = resolvedLocale;
}

export const MESSAGES_ZH = {
  // Settings navigation
  "settings.title": "设置",
  "settings.close": "关闭设置",
  "settings.tab.general": "通用",
  "settings.tab.members": "团队成员",
  "settings.tab.accounts": "账号",
  "settings.tab.cli": "CLI 工具",
  "settings.tab.plugins": "插件",
  "settings.tab.events": "外部事件收件口",
  "settings.tab.devices": "我的设备",
  "settings.tab.storage": "存储空间",
  "settings.tab.feedback": "意见反馈",

  // General settings — appearance & language
  "general.appearance.title": "外观",
  "general.appearance.connLost": "服务已断开",
  "general.appearance.connReconnecting": "重连中…",
  "general.appearance.connRetry": "重连",
  "general.style.catcafe.name": "猫咖",
  "general.style.catcafe.sub": "手绘猫头像 · 微暖纸面",
  "general.style.catcafe.title": "猫咖预置猫咪昵称、手绘猫头像与微暖纸面（不覆盖手动改过的成员）",
  "general.style.minimal.name": "简约",
  "general.style.minimal.sub": "CLI 原名 · 中性白纸",
  "general.style.minimal.title": "简约模式回归中性纸面，默认成员以 CLI 原名与官方图标呈现",
  "general.theme.groupLabel": "明暗外观",
  "general.theme.label": "明暗",
  "general.theme.light": "浅色纸面",
  "general.theme.dark": "深色模式",
  "general.theme.system": "跟随系统",
  "general.style.reconnectedHint": "（连接已恢复，可点击重试）",
  "general.style.switching": "切换中…",
  "general.style.retry": "重试",
  "general.style.dismissError": "关闭错误提示",

  "general.language.title": "语言",
  "general.language.hintAuto": "跟随主机（当前：{resolved}）",
  "general.language.hintManual": "即时生效，并同步作用于系统提示词与猫名",
  "general.language.auto": "跟随主机",
  "general.language.zhCN": "简体中文",
  "general.language.en": "English",
  "general.language.resolved.zh-CN": "简体中文",
  "general.language.resolved.en": "English",

  // General settings — sidebar & auto-archive
  "general.sidebar.title": "侧边栏",
  "general.sidebar.newTopicPos": "「新话题」按钮位置",
  "general.sidebar.newTopicPosHint": "悬停在「我的话题」标题或各项目行上时也会就近出现新建按钮",
  "general.sidebar.posTop": "置顶固定",
  "general.sidebar.posBottom": "贴底固定",
  "general.archive.title": "话题自动归档",
  "general.archive.desc": "长期未活跃的普通空闲话题会自动折进项目内「已归档」，保留完整历史与全文检索，新消息会自动唤醒；置顶、定时任务绑定与伙伴主猫话题永不自动归档。",
  "general.archive.idleDays": "多久未活跃后归档",
  "general.archive.customDays": "自定义天数",
  "general.archive.daysUnit": "天",
  "general.archive.preset.14.label": "14 天",
  "general.archive.preset.14.sub": "双周",
  "general.archive.preset.60.label": "60 天",
  "general.archive.preset.60.sub": "两月",
  "general.archive.preset.240.label": "240 天",
  "general.archive.preset.240.sub": "长留",
  "general.archive.preset.365.label": "365 天",
  "general.archive.preset.365.sub": "一年",

  // General settings — notifications
  "general.notify.title": "通知与提示音",
  "general.notify.enableDesktop": "桌面系统通知",
  "general.notify.enableSound": "提示音",
  "general.notify.preview": "试听 / 测试通知",

  // General settings — updates
  "general.update.title": "应用版本与更新",
  "general.update.checkNow": "检查更新",
  "general.update.checking": "检查中…",

  // Core navigation & sidebar
  "nav.workspace": "工作台",
  "nav.newTopic": "新话题",
  "nav.search": "搜索",
  "nav.inbox": "收件箱",
  "nav.works": "作品",
  "nav.library": "资源库",
  "nav.usage": "用量",
  "nav.schedules": "定时任务",
  "nav.friends": "好友与群聊",
  "nav.data": "数据与记忆",
  "nav.settings": "设置",
  "nav.myTopics": "我的话题",
  "nav.projects": "项目",
  "nav.archived": "已归档",

  // Topic statuses
  "status.idle": "空闲",
  "status.working": "干活中",
  "status.needs_reply": "等你回复",
  "status.error": "出错了",

  // Common actions
  "common.cancel": "取消",
  "common.confirm": "确认",
  "common.save": "保存",
  "common.saving": "保存中…",
  "common.delete": "删除",
  "common.retry": "重试",
  "common.close": "关闭",
  "common.send": "发送",
  "common.stop": "停止",
} as const;

export type MessageKey = keyof typeof MESSAGES_ZH;

export const MESSAGES_EN: Record<MessageKey, string> = {
  // Settings navigation
  "settings.title": "Settings",
  "settings.close": "Close settings",
  "settings.tab.general": "General",
  "settings.tab.members": "Members",
  "settings.tab.accounts": "Accounts",
  "settings.tab.cli": "CLI Tools",
  "settings.tab.plugins": "Plugins",
  "settings.tab.events": "Event Ingress",
  "settings.tab.devices": "My Devices",
  "settings.tab.storage": "Storage",
  "settings.tab.feedback": "Feedback",

  // General settings — appearance & language
  "general.appearance.title": "Appearance",
  "general.appearance.connLost": "Disconnected",
  "general.appearance.connReconnecting": "Reconnecting…",
  "general.appearance.connRetry": "Reconnect",
  "general.style.catcafe.name": "Cat Cafe",
  "general.style.catcafe.sub": "Cat avatars · Warm paper",
  "general.style.catcafe.title": "Cat Cafe preset nicknames, illustrated cat avatars, and warm paper surface (never overwrites custom member names)",
  "general.style.minimal.name": "Minimal",
  "general.style.minimal.sub": "CLI names · Neutral paper",
  "general.style.minimal.title": "Neutral paper surface with canonical CLI names and icons for default members",
  "general.theme.groupLabel": "Color theme",
  "general.theme.label": "Theme",
  "general.theme.light": "Light",
  "general.theme.dark": "Dark",
  "general.theme.system": "System",
  "general.style.reconnectedHint": " (Reconnected — click to retry)",
  "general.style.switching": "Switching…",
  "general.style.retry": "Retry",
  "general.style.dismissError": "Dismiss error",

  "general.language.title": "Language",
  "general.language.hintAuto": "Follows host (active: {resolved})",
  "general.language.hintManual": "Applies immediately across UI, cat names, and agent prompts",
  "general.language.auto": "Follow Host",
  "general.language.zhCN": "简体中文",
  "general.language.en": "English",
  "general.language.resolved.zh-CN": "Simplified Chinese",
  "general.language.resolved.en": "English",

  // General settings — sidebar & auto-archive
  "general.sidebar.title": "Sidebar",
  "general.sidebar.newTopicPos": "“New Topic” button position",
  "general.sidebar.newTopicPosHint": "A quick-create button also appears on hover over My Topics and each project row",
  "general.sidebar.posTop": "Pinned top",
  "general.sidebar.posBottom": "Pinned bottom",
  "general.archive.title": "Topic Auto-Archive",
  "general.archive.desc": "Idle topics inactive beyond this window fold automatically into each project's Archived list while staying searchable and waking on new messages. Pinned, scheduled, and Companion Main Cat topics never auto-archive.",
  "general.archive.idleDays": "Archive after inactivity",
  "general.archive.customDays": "Custom days",
  "general.archive.daysUnit": "days",
  "general.archive.preset.14.label": "14 days",
  "general.archive.preset.14.sub": "2 weeks",
  "general.archive.preset.60.label": "60 days",
  "general.archive.preset.60.sub": "2 months",
  "general.archive.preset.240.label": "240 days",
  "general.archive.preset.240.sub": "Long keep",
  "general.archive.preset.365.label": "365 days",
  "general.archive.preset.365.sub": "1 year",

  // General settings — notifications
  "general.notify.title": "Notifications & Sound",
  "general.notify.enableDesktop": "Desktop notifications",
  "general.notify.enableSound": "Alert sound",
  "general.notify.preview": "Test notification",

  // General settings — updates
  "general.update.title": "Version & Updates",
  "general.update.checkNow": "Check for updates",
  "general.update.checking": "Checking…",

  // Core navigation & sidebar
  "nav.workspace": "Workspace",
  "nav.newTopic": "New Topic",
  "nav.search": "Search",
  "nav.inbox": "Inbox",
  "nav.works": "Works",
  "nav.library": "Library",
  "nav.usage": "Usage",
  "nav.schedules": "Schedules",
  "nav.friends": "Friends & Groups",
  "nav.data": "Data & Memory",
  "nav.settings": "Settings",
  "nav.myTopics": "My Topics",
  "nav.projects": "Projects",
  "nav.archived": "Archived",

  // Topic statuses
  "status.idle": "Idle",
  "status.working": "Working",
  "status.needs_reply": "Needs Reply",
  "status.error": "Error",

  // Common actions
  "common.cancel": "Cancel",
  "common.confirm": "Confirm",
  "common.save": "Save",
  "common.saving": "Saving…",
  "common.delete": "Delete",
  "common.retry": "Retry",
  "common.close": "Close",
  "common.send": "Send",
  "common.stop": "Stop",
};

type ExtractParamNames<S extends string> =
  S extends `${string}{${infer Param}}${infer Rest}`
    ? Param | ExtractParamNames<Rest>
    : never;

export type MessageParams<K extends MessageKey> =
  [ExtractParamNames<(typeof MESSAGES_ZH)[K]>] extends [never]
    ? undefined
    : Record<ExtractParamNames<(typeof MESSAGES_ZH)[K]>, string | number>;

export type StaticMessageKey = {
  [K in MessageKey]: MessageParams<K> extends undefined ? K : never;
}[MessageKey];

export type TranslateFn = <K extends MessageKey>(
  key: K,
  ...args: MessageParams<K> extends undefined ? [] : [params: MessageParams<K>]
) => string;

export function translate<K extends MessageKey>(
  resolvedLocale: Locale,
  key: K,
  ...args: MessageParams<K> extends undefined ? [] : [params: MessageParams<K>]
): string {
  const table = resolvedLocale === "en" ? MESSAGES_EN : MESSAGES_ZH;
  let text: string = table[key] ?? MESSAGES_ZH[key] ?? key;
  const params = args[0] as Record<string, string | number> | undefined;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}

export function createTranslator(resolvedLocale: Locale): TranslateFn {
  return ((key: MessageKey, params?: Record<string, string | number>) =>
    (translate as (loc: Locale, k: MessageKey, p?: Record<string, string | number>) => string)(
      resolvedLocale,
      key,
      params,
    )) as TranslateFn;
}

export interface I18nContextValue {
  locale: LocalePref;
  resolvedLocale: Locale;
  isEn: boolean;
  t: TranslateFn;
  /** Inline bilingual selector for component-specific copy: `L("中文", "English")`. */
  L: <T = string>(zh: T, en: T) => T;
}

export function createI18nContextValue(
  locale: LocalePref,
  resolvedLocale: Locale,
): I18nContextValue {
  return {
    locale,
    resolvedLocale,
    isEn: resolvedLocale === "en",
    t: createTranslator(resolvedLocale),
    L: <T = string>(zh: T, en: T): T => (resolvedLocale === "en" ? en : zh),
  };
}

export const I18nContext = createContext<I18nContextValue>(
  createI18nContextValue("zh-CN", "zh-CN"),
);

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
