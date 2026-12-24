const key = "clowder-font-prefs";
export const defaultFonts = { ui: 14, content: 15 };
export const fontMax = { ui: 18, content: 22 };
export const fontMin = 12;
type Fonts = typeof defaultFonts;

function normalize(value: unknown, field: keyof Fonts) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(fontMin, Math.min(fontMax[field], Math.round(value)))
    : defaultFonts[field];
}

export function readFonts(): Fonts {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? "{}");
    return { ui: normalize(raw?.ui, "ui"), content: normalize(raw?.content, "content") };
  } catch {
    return defaultFonts;
  }
}

let current = defaultFonts;
const listeners = new Set<() => void>();

export function subscribeFonts(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const getFonts = () => current;

function apply(fonts: Fonts) {
  current = fonts;
  const style = document.documentElement.style;
  style.setProperty("--font-size-ui", fonts.ui + "px");
  style.setProperty("--font-size-content", fonts.content + "px");
  listeners.forEach((notify) => notify());
}

export function initFonts() {
  apply(readFonts());
  window.addEventListener("storage", (event) => {
    if (event.key === key || event.key === null) apply(readFonts());
  });
}

export function setFonts(fonts: Fonts) {
  const next = { ui: normalize(fonts.ui, "ui"), content: normalize(fonts.content, "content") };
  apply(next);
  try {
    if (next.ui === defaultFonts.ui && next.content === defaultFonts.content) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(next));
    }
  } catch {
    // Storage may be disabled. Keep the live preference for this window.
  }
}