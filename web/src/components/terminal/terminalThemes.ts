import type { ITheme, Terminal } from "@xterm/xterm";

const DARK_SURFACE_STORAGE_KEY = "clowder-term-dark-surface";

export const LIGHT_PAPER_THEME: ITheme = {
  background: "#ffffff",
  foreground: "#2b2924",
  cursor: "#2383e2",
  cursorAccent: "#ffffff",
  selectionBackground: "rgba(35, 131, 226, 0.18)",
  black: "#2b2924",
  red: "#c73232",
  green: "#0c725a",
  yellow: "#a65c08",
  blue: "#196ec2",
  magenta: "#7e43c9",
  cyan: "#0e7c86",
  white: "#e6e4de",
  brightBlack: "#76726a",
  brightRed: "#d94343",
  brightGreen: "#0f8a6e",
  brightYellow: "#c47f17",
  brightBlue: "#2383e2",
  brightMagenta: "#9552e8",
  brightCyan: "#1498a3",
  brightWhite: "#fafaf8",
};

export const CATCAFE_PAPER_THEME: ITheme = {
  ...LIGHT_PAPER_THEME,
  background: "#fffefb",
  foreground: "#332c25",
  cursor: "#b85f2e",
  selectionBackground: "rgba(184, 95, 46, 0.18)",
  blue: "#9e4e22",
  brightBlue: "#b85f2e",
};

export const WARM_CHARCOAL_THEME: ITheme = {
  background: "#1b1a18",
  foreground: "#e2dfd9",
  cursor: "#5aa5f0",
  cursorAccent: "#1b1a18",
  selectionBackground: "rgba(118, 182, 246, 0.28)",
  black: "#2a2825",
  red: "#ff7c72",
  green: "#5dd3a8",
  yellow: "#e9b153",
  blue: "#76b6f6",
  magenta: "#c59cf2",
  cyan: "#5cc8d4",
  white: "#dcd9d2",
  brightBlack: "#8a867e",
  brightRed: "#ff9a92",
  brightGreen: "#7be0bc",
  brightYellow: "#f2c679",
  brightBlue: "#98c9f8",
  brightMagenta: "#d7b8f8",
  brightCyan: "#82dae3",
  brightWhite: "#f5f3ef",
};

export function readTerminalDarkSurface(): boolean {
  try {
    return window.localStorage.getItem(DARK_SURFACE_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeTerminalDarkSurface(dark: boolean): void {
  try {
    window.localStorage.setItem(DARK_SURFACE_STORAGE_KEY, dark ? "1" : "0");
  } catch {
    // ignore storage errors
  }
}

export function resolveTerminalSurfaceTheme(preferDark: boolean): {
  theme: ITheme;
  isDarkSurface: boolean;
  appDark: boolean;
} {
  const root = typeof document !== "undefined" ? document.documentElement : null;
  const appDark = root?.dataset.theme === "dark";
  const isCatCafe = root?.dataset.uiStyle === "catcafe";
  if (appDark || preferDark) {
    return { theme: WARM_CHARCOAL_THEME, isDarkSurface: true, appDark };
  }
  return {
    theme: isCatCafe ? CATCAFE_PAPER_THEME : LIGHT_PAPER_THEME,
    isDarkSurface: false,
    appDark,
  };
}

export function shortDirName(cwd: string): string {
  const trimmed = cwd.replace(/[\\/]+$/, "");
  if (!trimmed) return "~";
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || trimmed;
}

export function formatDisplayCwd(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) return "~";
  return trimmed
    .replace(/^\/Users\/[^/]+(?=\/|$)/, "~")
    .replace(/^\/home\/[^/]+(?=\/|$)/, "~")
    .replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/, "~");
}

export function buildTerminalTabTitle(shell: string | undefined, cwd: string): string {
  const sh = (shell || "shell").trim();
  const dir = shortDirName(cwd);
  return dir && dir !== "~" ? `${sh} · ${dir}` : sh;
}

export function extractTerminalQuote(term: Terminal): string {
  const selected = term.getSelection().trim();
  if (selected) {
    return "```\n" + selected + "\n```";
  }
  const buf = term.buffer.active;
  const lines: string[] = [];
  for (let i = buf.length - 1; i >= 0 && lines.length < 36; i--) {
    const line = buf.getLine(i)?.translateToString(true) ?? "";
    if (!line.trim() && lines.length === 0) continue;
    lines.push(line);
  }
  lines.reverse();
  while (lines.length > 0 && !lines[0].trim()) lines.shift();
  if (lines.length === 0) return "";
  return "```\n" + lines.join("\n") + "\n```";
}
