import type { ThemeValues } from "./themeEditor.ts";

// Hold only edits made in this window. On a 412, replacing the source then
// updates every untouched key, including fields not exposed by the editor.
export function applyThemeEdits(source: ThemeValues | undefined, edits: Partial<ThemeValues>): ThemeValues {
  return {
    font: edits.font ?? source?.font ?? "",
    radius: edits.radius ?? source?.radius ?? "",
    unlinkAccent: edits.unlinkAccent ?? source?.unlinkAccent,
    light: { ...source?.light, ...edits.light },
    dark: { ...source?.dark, ...edits.dark },
  };
}

export function themeColors(L: (zh: string, en: string) => string) {
  return {
    shell: L("侧栏", "Sidebar"),
    paper: L("纸面", "Paper"),
    card: L("卡片", "Card"),
    ink: L("正文", "Text"),
    "ink-2": L("次要文字", "Secondary"),
    blue: L("强调色", "Accent"),
    "blue-hover": L("悬停", "Hover"),
    "blue-solid": L("按钮", "Button"),
    hairline: L("分隔线", "Divider"),
  };
}

function rgb(color: string) {
  return [1, 3, 5].map((i) => Number.parseInt(color.slice(i, i + 2), 16) / 255);
}
function luminance(color: number[]) {
  const [r, g, b] = color.map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function contrast(a: string, b: string) {
  const background = rgb(b);
  const alpha = a.length === 9 ? parseInt(a.slice(7), 16) / 255 : 1;
  const composite = rgb(a).map((x, i) => x * alpha + background[i] * (1 - alpha));
  const l = luminance(composite),
    m = luminance(background);
  return (Math.max(l, m) + 0.05) / (Math.min(l, m) + 0.05);
}
function mix(color: string, target: number, pct: number) {
  return (
    "#" +
    rgb(color)
      .map((x) =>
        Math.round((x * (1 - pct) + target * pct) * 255)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}
export function accentColors(blue: string, dark: boolean) {
  blue = blue.slice(0, 7);
  let solid = blue;
  for (let i = 1; i <= 10 && contrast(solid, "#ffffff") < 4.5; i++) solid = mix(blue, 0, i / 10);
  return {
    blue,
    "blue-hover": mix(blue, dark ? 1 : 0, 0.18),
    "blue-solid": solid,
    "blue-solid-hover": mix(solid, 0, 0.15),
    "blue-tint": blue + (dark ? "30" : "1c"),
    "blue-on-solid": "#ffffff",
  };
}
