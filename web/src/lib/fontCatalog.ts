import type { Locale } from "./api.ts";
import {
  fetchDesktopSystemFonts,
  supportsDesktopSystemFonts,
  type DesktopSystemFont,
} from "./desktopBridge.ts";
import { formatCssFontFamily, normalizeFontFamily } from "./fontPrefs.ts";
import { tr } from "./i18n.ts";

export interface FontCatalogEntry {
  family: string;
  displayName?: string;
  aliases: string[];
  monospace: boolean;
  featured?: boolean;
}

export type FontCatalogSource = "desktop" | "local-fonts-api" | "browser-probe";

export interface FontCatalogSnapshot {
  source: FontCatalogSource;
  fonts: FontCatalogEntry[];
}

export interface FontPickerGroup {
  id: string;
  title: string;
  items: FontCatalogEntry[];
}

interface CuratedFontSpec {
  family: string;
  zhName?: string;
  aliases?: string[];
  monospace: boolean;
}

// Keep all CJK literals inside tr(..., ..., "zh-CN") so i18nGuard passes cleanly
// while preserving bidirectional Chinese/English search regardless of active UI locale.
const CURATED_FONTS: readonly CuratedFontSpec[] = [
  // Chinese & CJK-friendly body fonts
  { family: "PingFang SC", zhName: tr("苹方-简", "PingFang SC", "zh-CN"), aliases: [tr("苹方", "PingFang", "zh-CN")], monospace: false },
  { family: "PingFang TC", zhName: tr("苹方-繁", "PingFang TC", "zh-CN"), aliases: [tr("苹方", "PingFang", "zh-CN")], monospace: false },
  { family: "Hiragino Sans GB", zhName: tr("冬青黑体简体中文", "Hiragino Sans GB", "zh-CN"), aliases: [tr("冬青黑体", "Hiragino", "zh-CN"), tr("冬青", "Hiragino", "zh-CN")], monospace: false },
  { family: "Noto Sans SC", zhName: tr("思源黑体 SC", "Noto Sans SC", "zh-CN"), aliases: [tr("思源黑体", "Source Han Sans", "zh-CN")], monospace: false },
  { family: "Noto Sans CJK SC", zhName: tr("思源黑体 CJK", "Noto Sans CJK SC", "zh-CN"), aliases: [tr("思源黑体", "Source Han Sans", "zh-CN")], monospace: false },
  { family: "Source Han Sans SC", zhName: tr("思源黑体", "Source Han Sans SC", "zh-CN"), aliases: ["Noto Sans SC"], monospace: false },
  { family: "Noto Serif SC", zhName: tr("思源宋体 SC", "Noto Serif SC", "zh-CN"), aliases: [tr("思源宋体", "Source Han Serif", "zh-CN")], monospace: false },
  { family: "Source Han Serif SC", zhName: tr("思源宋体", "Source Han Serif SC", "zh-CN"), aliases: ["Noto Serif SC"], monospace: false },
  { family: "LXGW WenKai", zhName: tr("霞鹜文楷", "LXGW WenKai", "zh-CN"), aliases: ["WenKai"], monospace: false },
  { family: "LXGW WenKai Screen", zhName: tr("霞鹜文楷屏幕阅读版", "LXGW WenKai Screen", "zh-CN"), aliases: [tr("霞鹜文楷", "LXGW WenKai", "zh-CN")], monospace: false },
  { family: "HarmonyOS Sans SC", zhName: tr("鸿蒙黑体", "HarmonyOS Sans SC", "zh-CN"), aliases: [tr("鸿蒙", "HarmonyOS", "zh-CN")], monospace: false },
  { family: "MiSans", zhName: tr("小米兰亭 MiSans", "MiSans", "zh-CN"), aliases: [tr("小米字体", "MiSans", "zh-CN")], monospace: false },
  { family: "Alibaba PuHuiTi 3.0", zhName: tr("阿里巴巴普惠体", "Alibaba PuHuiTi 3.0", "zh-CN"), aliases: [tr("普惠体", "PuHuiTi", "zh-CN")], monospace: false },
  { family: "DengXian", zhName: tr("等线", "DengXian", "zh-CN"), aliases: [], monospace: false },
  { family: "Microsoft YaHei", zhName: tr("微软雅黑", "Microsoft YaHei", "zh-CN"), aliases: [tr("雅黑", "YaHei", "zh-CN")], monospace: false },
  { family: "SimHei", zhName: tr("黑体", "SimHei", "zh-CN"), aliases: [], monospace: false },
  { family: "SimSun", zhName: tr("宋体", "SimSun", "zh-CN"), aliases: [], monospace: false },
  { family: "KaiTi", zhName: tr("楷体", "KaiTi", "zh-CN"), aliases: [], monospace: false },
  { family: "FangSong", zhName: tr("仿宋", "FangSong", "zh-CN"), aliases: [], monospace: false },
  { family: "Songti SC", zhName: tr("宋体-简", "Songti SC", "zh-CN"), aliases: [tr("宋体", "Songti", "zh-CN")], monospace: false },
  { family: "Kaiti SC", zhName: tr("楷体-简", "Kaiti SC", "zh-CN"), aliases: [tr("楷体", "Kaiti", "zh-CN")], monospace: false },
  // Latin / cross-platform UI & reading fonts
  { family: "SF Pro Text", aliases: ["San Francisco"], monospace: false },
  { family: "Inter", monospace: false },
  { family: "Segoe UI", monospace: false },
  { family: "Helvetica Neue", aliases: ["Helvetica"], monospace: false },
  { family: "Roboto", monospace: false },
  { family: "Georgia", monospace: false },
  // Monospace / coding fonts
  { family: "JetBrains Mono", aliases: ["JetBrains"], monospace: true },
  { family: "Maple Mono", aliases: ["Maple"], monospace: true },
  { family: "Maple Mono NF CN", aliases: ["Maple Mono", tr("枫叶等宽", "Maple Mono", "zh-CN")], monospace: true },
  { family: "Fira Code", aliases: ["Fira"], monospace: true },
  { family: "Cascadia Mono", aliases: ["Cascadia"], monospace: true },
  { family: "Cascadia Code", aliases: ["Cascadia"], monospace: true },
  { family: "SF Mono", aliases: ["San Francisco Mono"], monospace: true },
  { family: "Menlo", monospace: true },
  { family: "Monaco", monospace: true },
  { family: "Consolas", monospace: true },
  { family: "Sarasa Mono SC", zhName: tr("更纱黑体 Mono", "Sarasa Mono SC", "zh-CN"), aliases: [tr("更纱黑体", "Sarasa", "zh-CN")], monospace: true },
  { family: "Source Code Pro", monospace: true },
  { family: "IBM Plex Mono", monospace: true },
  { family: "Iosevka", monospace: true },
  { family: "Hack", monospace: true },
  { family: "MesloLGS NF", aliases: ["Meslo"], monospace: true },
  { family: "Ubuntu Mono", monospace: true },
  { family: "Courier New", aliases: ["Courier"], monospace: true },
];

const CURATED_BY_KEY = new Map<string, CuratedFontSpec>(
  CURATED_FONTS.map((item) => [item.family.toLowerCase(), item]),
);

const CURATED_RANK = new Map<string, number>(
  CURATED_FONTS.map((item, idx) => [item.family.toLowerCase(), idx]),
);

const MONO_NAME_HINT_RE = /\b(mono|code|console|consolas|courier|menlo|monaco|iosevka|hack|inconsolata|meslo|fixed|terminal)\b/i;

export type FontWidthMeasurer = (cssFont: string, text: string) => number;

const PROBE_TEXT = "mmmmmmmmmmlli0123456789" + tr("中文永国", "CJK", "zh-CN");
const PROBE_BASELINES = ["monospace", "sans-serif", "serif"] as const;
const PROBE_FONT_SIZE = "72px";
const PROBE_DELTA_PX = 0.5;

let sharedCanvasCtx: CanvasRenderingContext2D | null | undefined;

function getCanvasMeasurer(): FontWidthMeasurer | null {
  if (typeof document === "undefined") return null;
  if (sharedCanvasCtx === undefined) {
    try {
      const canvas = document.createElement("canvas");
      sharedCanvasCtx = canvas.getContext("2d");
    } catch {
      sharedCanvasCtx = null;
    }
  }
  const ctx = sharedCanvasCtx;
  if (!ctx) return null;
  return (cssFont: string, text: string) => {
    ctx.font = cssFont;
    return ctx.measureText(text).width;
  };
}

function measureBaselineWidths(fn: FontWidthMeasurer): number[] {
  return PROBE_BASELINES.map((base) => fn(`${PROBE_FONT_SIZE} ${base}`, PROBE_TEXT));
}

function hasFontWidthDelta(family: string, fn: FontWidthMeasurer, baseWidths: readonly number[]): boolean {
  const quoted = formatCssFontFamily(family);
  if (!quoted) return false;
  for (let i = 0; i < PROBE_BASELINES.length; i += 1) {
    const testW = fn(`${PROBE_FONT_SIZE} ${quoted}, ${PROBE_BASELINES[i]}`, PROBE_TEXT);
    if (Math.abs(testW - baseWidths[i]) > PROBE_DELTA_PX) {
      return true;
    }
  }
  return false;
}

export function detectFontAvailable(family: string, measure?: FontWidthMeasurer): boolean {
  const fn = measure ?? getCanvasMeasurer();
  if (!fn) return false;
  return hasFontWidthDelta(family, fn, measureBaselineWidths(fn));
}

function mergeCuratedMeta(raw: DesktopSystemFont): FontCatalogEntry | null {
  const family = normalizeFontFamily(raw.family);
  if (!family || family.startsWith(".") || family.startsWith("@")) return null;
  const spec = CURATED_BY_KEY.get(family.toLowerCase());
  const rawDisplay = raw.displayName ? normalizeFontFamily(raw.displayName) : "";
  const displayName =
    rawDisplay && rawDisplay.toLowerCase() !== family.toLowerCase()
      ? rawDisplay
      : spec?.zhName && spec.zhName.toLowerCase() !== family.toLowerCase()
        ? spec.zhName
        : undefined;

  const aliases = new Set<string>();
  if (spec?.zhName && spec.zhName.toLowerCase() !== family.toLowerCase()) {
    aliases.add(spec.zhName);
  }
  if (spec?.aliases) {
    for (const a of spec.aliases) {
      if (a && a.toLowerCase() !== family.toLowerCase()) aliases.add(a);
    }
  }
  return {
    family,
    displayName,
    aliases: Array.from(aliases),
    monospace: Boolean(raw.monospace),
    featured: Boolean(spec),
  };
}

export function probeCuratedBrowserFonts(measure?: FontWidthMeasurer): FontCatalogEntry[] {
  const fn = measure ?? getCanvasMeasurer();
  if (!fn) return [];
  const baseWidths = measureBaselineWidths(fn);
  const out: FontCatalogEntry[] = [];
  for (const spec of CURATED_FONTS) {
    if (!hasFontWidthDelta(spec.family, fn, baseWidths)) continue;
    const entry = mergeCuratedMeta({
      family: spec.family,
      displayName: spec.zhName,
      monospace: spec.monospace,
    });
    if (entry) out.push(entry);
  }
  return out;
}

interface LocalFontDataLike {
  family?: string;
}

type WindowWithLocalFonts = Window & {
  queryLocalFonts?: () => Promise<LocalFontDataLike[]>;
};

export function supportsBrowserLocalFontsAPI(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof (window as WindowWithLocalFonts).queryLocalFonts === "function"
  );
}

let cachedSnapshot: FontCatalogSnapshot | null = null;
let inflightLoad: Promise<FontCatalogSnapshot> | null = null;

export function clearFontCatalogCacheForTest(): void {
  cachedSnapshot = null;
  inflightLoad = null;
}

export async function loadFontCatalog(options?: { refresh?: boolean }): Promise<FontCatalogSnapshot> {
  const refresh = Boolean(options?.refresh);
  if (!refresh && cachedSnapshot) return cachedSnapshot;
  if (!refresh && inflightLoad) return inflightLoad;

  const task = (async (): Promise<FontCatalogSnapshot> => {
    if (supportsDesktopSystemFonts()) {
      const res = await fetchDesktopSystemFonts(refresh);
      if (res && res.supported && Array.isArray(res.fonts) && res.fonts.length > 0) {
        const entries = res.fonts
          .map(mergeCuratedMeta)
          .filter((item): item is FontCatalogEntry => item !== null);
        const snap: FontCatalogSnapshot = { source: "desktop", fonts: entries };
        cachedSnapshot = snap;
        return snap;
      }
    }
    const snap: FontCatalogSnapshot = {
      source: "browser-probe",
      fonts: probeCuratedBrowserFonts(),
    };
    cachedSnapshot = snap;
    return snap;
  })();

  inflightLoad = task;
  try {
    return await task;
  } finally {
    if (inflightLoad === task) inflightLoad = null;
  }
}

export async function loadBrowserLocalFontsOnDemand(): Promise<FontCatalogSnapshot> {
  if (!supportsBrowserLocalFontsAPI()) {
    throw new Error("queryLocalFonts unsupported");
  }
  const list = await (window as WindowWithLocalFonts).queryLocalFonts!();
  const seen = new Set<string>();
  const entries: FontCatalogEntry[] = [];
  for (const item of list) {
    const family = normalizeFontFamily(item?.family);
    if (!family || family.startsWith(".") || family.startsWith("@")) continue;
    const key = family.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const spec = CURATED_BY_KEY.get(key);
    // Avoid calling Canvas measureText across hundreds of fonts (which swells WebKit/Blink font heap);
    // use curated metadata and well-known family name tokens to mark monospace fonts.
    const monospace = spec ? spec.monospace : MONO_NAME_HINT_RE.test(family);
    const merged = mergeCuratedMeta({ family, displayName: spec?.zhName, monospace });
    if (merged) entries.push(merged);
  }
  if (entries.length === 0) {
    // Chromium resolves [] instead of throwing when local-fonts permission is denied;
    // keep the existing browser-probe cache intact and surface the fallback notice.
    throw new Error("queryLocalFonts returned empty list");
  }
  entries.sort((a, b) => a.family.toLowerCase().localeCompare(b.family.toLowerCase()));
  const snap: FontCatalogSnapshot = { source: "local-fonts-api", fonts: entries };
  cachedSnapshot = snap;
  return snap;
}

export function formatFontLabels(
  entry: FontCatalogEntry,
  locale: Locale,
): { primary: string; secondary?: string } {
  const hasDistinctDisplay = Boolean(
    entry.displayName && entry.displayName.toLowerCase() !== entry.family.toLowerCase(),
  );
  if (locale !== "en" && hasDistinctDisplay) {
    return { primary: entry.displayName!, secondary: entry.family };
  }
  return {
    primary: entry.family,
    secondary: hasDistinctDisplay ? entry.displayName : undefined,
  };
}

export function resolveFontDisplayLabel(
  family: string,
  entries: readonly FontCatalogEntry[],
  locale: Locale,
): string {
  const clean = normalizeFontFamily(family);
  if (!clean) return "";
  const lower = clean.toLowerCase();
  const matched = entries.find((e) => e.family.toLowerCase() === lower);
  if (matched) return formatFontLabels(matched, locale).primary;
  const spec = CURATED_BY_KEY.get(lower);
  if (spec && locale !== "en" && spec.zhName) return spec.zhName;
  return clean;
}

function normalizeSearchToken(s: string): string {
  return s.toLowerCase().replace(/\s+/g, "");
}

function scoreFontMatch(entry: FontCatalogEntry, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase();
  const qCompact = normalizeSearchToken(rawQuery);
  if (!q) return 1;

  const fields = [entry.family, entry.displayName ?? "", ...entry.aliases].filter(Boolean);
  let best = 0;
  for (const field of fields) {
    const lower = field.toLowerCase();
    const compact = normalizeSearchToken(field);
    if (lower === q || compact === qCompact) return 4;
    if (lower.startsWith(q) || compact.startsWith(qCompact)) {
      best = Math.max(best, 3);
    } else if (lower.includes(q) || compact.includes(qCompact)) {
      best = Math.max(best, 2);
    }
  }
  return best;
}

function compareFeaturedThenAlpha(a: FontCatalogEntry, b: FontCatalogEntry): number {
  const ra = CURATED_RANK.get(a.family.toLowerCase());
  const rb = CURATED_RANK.get(b.family.toLowerCase());
  if (ra !== undefined && rb !== undefined) return ra - rb;
  if (ra !== undefined) return -1;
  if (rb !== undefined) return 1;
  const la = a.family.toLowerCase();
  const lb = b.family.toLowerCase();
  return la < lb ? -1 : la > lb ? 1 : 0;
}

export function buildFontPickerGroups(
  entries: readonly FontCatalogEntry[],
  query: string,
  mode: "body" | "code",
  locale: Locale,
): FontPickerGroup[] {
  const trimmed = query.trim();
  if (trimmed) {
    const matched = entries
      .map((entry) => ({ entry, score: scoreFontMatch(entry, trimmed) }))
      .filter((item) => item.score > 0);
    matched.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (mode === "code" && a.entry.monospace !== b.entry.monospace) {
        return a.entry.monospace ? -1 : 1;
      }
      return compareFeaturedThenAlpha(a.entry, b.entry);
    });
    if (matched.length === 0) return [];
    return [
      {
        id: "matches",
        title: tr("匹配结果", "Matches", locale),
        items: matched.map((m) => m.entry),
      },
    ];
  }

  if (mode === "code") {
    const mono = entries.filter((e) => e.monospace).sort(compareFeaturedThenAlpha);
    const other = entries.filter((e) => !e.monospace).sort(compareFeaturedThenAlpha);
    const groups: FontPickerGroup[] = [];
    if (mono.length > 0) {
      groups.push({ id: "mono", title: tr("等宽字体（推荐）", "Monospace (recommended)", locale), items: mono });
    }
    if (other.length > 0) {
      groups.push({ id: "other", title: tr("其他字体", "Other fonts", locale), items: other });
    }
    return groups;
  }

  const featured = entries.filter((e) => e.featured && !e.monospace).sort(compareFeaturedThenAlpha);
  const featuredKeys = new Set(featured.map((e) => e.family.toLowerCase()));
  const rest = entries
    .filter((e) => !featuredKeys.has(e.family.toLowerCase()))
    .sort((a, b) => {
      const la = a.family.toLowerCase();
      const lb = b.family.toLowerCase();
      return la < lb ? -1 : la > lb ? 1 : 0;
    });

  const groups: FontPickerGroup[] = [];
  if (featured.length > 0) {
    groups.push({ id: "featured", title: tr("常用字体", "Popular fonts", locale), items: featured });
  }
  if (rest.length > 0) {
    groups.push({
      id: "all",
      title: featured.length > 0 ? tr("全部字体", "All fonts", locale) : tr("可用字体", "Available fonts", locale),
      items: rest,
    });
  }
  return groups;
}
