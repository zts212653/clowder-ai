const key = "clowder-font-prefs";

export const DEFAULT_FONT_BODY_STACK =
  '-apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", "Noto Sans SC", "DengXian", "Helvetica Neue", Helvetica, sans-serif';
export const DEFAULT_FONT_CODE_STACK =
  '"Noto Sans Mono Variable", "Noto Sans Mono", ui-monospace, "SF Mono", "SFMono-Regular", Menlo, "Cascadia Mono", Consolas, -apple-system, "PingFang SC", "Noto Sans SC", "DengXian", monospace';

export const defaultFonts = { ui: 14, content: 15, bodyFamily: "", codeFamily: "" };
export const fontMax = { ui: 18, content: 22 };
export const fontMin = 12;
export type FontPrefs = typeof defaultFonts;

const MAX_FONT_FAMILY_LEN = 120;
const CSS_GENERIC_FAMILIES = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded",
]);

function normalizeSize(value: unknown, field: "ui" | "content"): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(fontMin, Math.min(fontMax[field], Math.round(value)))
    : defaultFonts[field];
}

export function normalizeFontFamily(value: unknown): string {
  if (typeof value !== "string") return "";
  let s = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) s += value[i];
  }
  s = s.replace(/[;{}<>]/g, "").replace(/\s+/g, " ").trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    s = s.slice(1, -1).trim();
  }
  if (s.length > MAX_FONT_FAMILY_LEN) {
    s = s.slice(0, MAX_FONT_FAMILY_LEN).trim();
  }
  return s;
}

export function formatCssFontFamily(family: string): string {
  const clean = normalizeFontFamily(family);
  if (!clean) return "";
  if (CSS_GENERIC_FAMILIES.has(clean.toLowerCase())) {
    return clean.toLowerCase();
  }
  return `"${clean.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function resolveFontBodyStack(bodyFamily: string): string {
  const custom = formatCssFontFamily(bodyFamily);
  return custom ? `${custom}, ${DEFAULT_FONT_BODY_STACK}` : DEFAULT_FONT_BODY_STACK;
}

export function resolveFontCodeStack(codeFamily: string): string {
  const custom = formatCssFontFamily(codeFamily);
  return custom ? `${custom}, ${DEFAULT_FONT_CODE_STACK}` : DEFAULT_FONT_CODE_STACK;
}

export function hasCustomFontPrefs(fonts: FontPrefs): boolean {
  return (
    fonts.ui !== defaultFonts.ui ||
    fonts.content !== defaultFonts.content ||
    fonts.bodyFamily !== defaultFonts.bodyFamily ||
    fonts.codeFamily !== defaultFonts.codeFamily
  );
}

export function readFonts(): FontPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? "{}");
    return {
      ui: normalizeSize(raw?.ui, "ui"),
      content: normalizeSize(raw?.content, "content"),
      bodyFamily: normalizeFontFamily(raw?.bodyFamily),
      codeFamily: normalizeFontFamily(raw?.codeFamily),
    };
  } catch {
    return defaultFonts;
  }
}

let current: FontPrefs = defaultFonts;
let storageBound = false;
const listeners = new Set<() => void>();

export function subscribeFonts(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const getFonts = () => current;

function apply(fonts: FontPrefs) {
  current = fonts;
  if (typeof document !== "undefined") {
    const style = document.documentElement.style;
    style.setProperty("--font-size-ui", fonts.ui + "px");
    style.setProperty("--font-size-content", fonts.content + "px");
    if (fonts.bodyFamily) {
      style.setProperty("--font-body", resolveFontBodyStack(fonts.bodyFamily));
    } else {
      style.removeProperty("--font-body");
    }
    if (fonts.codeFamily) {
      style.setProperty("--font-code", resolveFontCodeStack(fonts.codeFamily));
    } else {
      style.removeProperty("--font-code");
    }
  }
  listeners.forEach((notify) => notify());
}

export function initFonts() {
  apply(readFonts());
  if (!storageBound && typeof window !== "undefined") {
    storageBound = true;
    window.addEventListener("storage", (event) => {
      if (event.key === key || event.key === null) apply(readFonts());
    });
  }
}

export function setFonts(fonts: FontPrefs) {
  const next: FontPrefs = {
    ui: normalizeSize(fonts.ui, "ui"),
    content: normalizeSize(fonts.content, "content"),
    bodyFamily: normalizeFontFamily(fonts.bodyFamily),
    codeFamily: normalizeFontFamily(fonts.codeFamily),
  };
  apply(next);
  try {
    if (!hasCustomFontPrefs(next)) {
      localStorage.removeItem(key);
    } else {
      const payload: Record<string, number | string> = { ui: next.ui, content: next.content };
      if (next.bodyFamily) payload.bodyFamily = next.bodyFamily;
      if (next.codeFamily) payload.codeFamily = next.codeFamily;
      localStorage.setItem(key, JSON.stringify(payload));
    }
  } catch {
    // Storage may be disabled. Keep the live preference for this window.
  }
}
