import { getFonts, resolveFontBodyStack, resolveFontCodeStack } from "../../lib/fontPrefs.ts";
import { buildVisualBridgeScript } from "./htmlVisualFallback.ts";

export const INLINE_HEIGHT_LIMIT = 480;

export const IFRAME_CSP =
  "default-src 'none'; " +
  "script-src 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://esm.sh; " +
  "style-src 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://fonts.googleapis.com; " +
  "font-src data: https://fonts.gstatic.com https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com; " +
  "img-src data: blob: http://127.0.0.1:* http://localhost:* https:; " +
  "connect-src 'none';";

export function getResolvedTheme(): "dark" | "light" {
  if (typeof document === "undefined") return "light";
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

const DARK_THEME_CSS = `:root {
  color-scheme: dark;
  --paper: #1c1c1b;
  --subtle: #242422;
  --elevated: #242422;
  --hover: rgba(255, 255, 255, 0.055);
  --ink-strong: #f4f3ef;
  --ink: #dcdad6;
  --ink-2: #b4b1ab;
  --ink-3: #908d86;
  --hairline: rgba(255, 255, 255, 0.1);
  --hairline-strong: rgba(255, 255, 255, 0.18);
  --blue: #3b93ec;
  --blue-tint: rgba(59, 147, 236, 0.18);
  --green: #4dab9a;
  --green-tint: rgba(77, 171, 154, 0.15);
  --amber: #e6a944;
  --amber-tint: rgba(230, 169, 68, 0.14);
  --danger: #ff7369;
  --danger-tint: rgba(255, 115, 105, 0.16);

  /* Orca & shadcn compatible aliases */
  --background: #1c1c1b;
  --foreground: #dcdad6;
  --card: #232321;
  --card-foreground: #f4f3ef;
  --popover: #242422;
  --popover-foreground: #f4f3ef;
  --primary: #1f75cb;
  --primary-foreground: #ffffff;
  --secondary: #2b2b29;
  --secondary-foreground: #dcdad6;
  --muted: #242422;
  --muted-foreground: #a5a29c;
  --accent: rgba(255, 255, 255, 0.08);
  --accent-foreground: #f4f3ef;
  --destructive: #ff7369;
  --destructive-foreground: #ffffff;
  --border: rgba(255, 255, 255, 0.12);
  --input: rgba(255, 255, 255, 0.14);
  --ring: #3b93ec;
  --radius: 8px;
  --font-sans: var(--font-body);
  --font-mono: var(--font-code);
  --chart-1: #3b93ec;
  --chart-2: #4dab9a;
  --chart-3: #e6a944;
  --chart-4: #a78bfa;
  --chart-5: #ff7369;
  --scrollbar-thumb: rgba(255, 255, 255, 0.16);
  --scrollbar-thumb-hover: rgba(255, 255, 255, 0.3);
  --scrollbar-thumb-active: rgba(255, 255, 255, 0.42);
}`;

const LIGHT_THEME_CSS = `:root {
  color-scheme: light;
  --paper: #ffffff;
  --subtle: #f5f5f3;
  --elevated: #ffffff;
  --hover: rgba(55, 53, 47, 0.048);
  --ink-strong: #171715;
  --ink: #37352f;
  --ink-2: rgba(55, 53, 47, 0.65);
  --ink-3: rgba(55, 53, 47, 0.45);
  --hairline: rgba(55, 53, 47, 0.09);
  --hairline-strong: rgba(55, 53, 47, 0.16);
  --blue: #2383e2;
  --blue-tint: rgba(35, 131, 226, 0.1);
  --green: #0f7b6c;
  --green-tint: rgba(15, 123, 108, 0.09);
  --amber: #c47f17;
  --amber-tint: rgba(196, 127, 23, 0.09);
  --danger: #d94343;
  --danger-tint: rgba(217, 67, 67, 0.1);

  /* Orca & shadcn compatible aliases */
  --background: #ffffff;
  --foreground: #37352f;
  --card: #ffffff;
  --card-foreground: #171715;
  --popover: #ffffff;
  --popover-foreground: #171715;
  --primary: #1d72c8;
  --primary-foreground: #ffffff;
  --secondary: #f2f2ef;
  --secondary-foreground: #37352f;
  --muted: #f5f5f3;
  --muted-foreground: rgba(55, 53, 47, 0.6);
  --accent: rgba(55, 53, 47, 0.06);
  --accent-foreground: #171715;
  --destructive: #d94343;
  --destructive-foreground: #ffffff;
  --border: rgba(55, 53, 47, 0.1);
  --input: rgba(55, 53, 47, 0.15);
  --ring: #2383e2;
  --radius: 8px;
  --font-sans: var(--font-body);
  --font-mono: var(--font-code);
  --chart-1: #2383e2;
  --chart-2: #0f7b6c;
  --chart-3: #c47f17;
  --chart-4: #7c5cdb;
  --chart-5: #d94343;
  --scrollbar-thumb: rgba(55, 53, 47, 0.16);
  --scrollbar-thumb-hover: rgba(55, 53, 47, 0.3);
  --scrollbar-thumb-active: rgba(55, 53, 47, 0.42);
}`;

export function buildThemeCss(theme: "dark" | "light"): string {
  const fonts = getFonts();
  const base = theme === "dark" ? DARK_THEME_CSS : LIGHT_THEME_CSS;
  return `${base}\n:root {\n  --font-body: ${resolveFontBodyStack(fonts.bodyFamily)};\n  --font-code: ${resolveFontCodeStack(fonts.codeFamily)};\n}`;
}

export function postThemeCssToIframe(
  iframe: { contentWindow?: { postMessage(msg: unknown, targetOrigin: string): void } | null } | null,
  theme: "dark" | "light" = getResolvedTheme(),
): void {
  iframe?.contentWindow?.postMessage({ __clowderTheme: true, css: buildThemeCss(theme) }, "*");
}

/**
 * Low-specificity base design system injected inside `@layer clowder-base`.
 * Any unlayered author `<style>` inside the HTML naturally overrides every rule here,
 * preserving full compatibility with custom widgets while making plain semantic HTML
 * and optional `.ui-*` primitives match Clowder's quiet paper aesthetic out of the box.
 */
export const SANDBOX_BASE_STYLE = `@layer clowder-base {
  *, *::before, *::after { box-sizing: border-box; }
  html {
    margin: 0;
    padding: 0;
    height: auto;
    background: transparent;
  }
  body {
    display: flow-root;
    margin: 0;
    padding: 2px;
    height: auto;
    background: transparent;
    color: var(--foreground);
    font-family: var(--font-sans);
    font-size: 14px;
    line-height: 1.55;
    text-autospace: normal;
    -webkit-font-smoothing: antialiased;
    overflow-x: auto;
  }

  /* Typography */
  h1, h2, h3, h4 {
    margin: 0 0 0.45em;
    color: var(--ink-strong);
    font-weight: 600;
    line-height: 1.3;
    text-wrap: balance;
  }
  h1 { font-size: 1.25rem; letter-spacing: -0.012em; }
  h2 { font-size: 1.075rem; letter-spacing: -0.012em; }
  h3 { font-size: 0.95rem; }
  h4 { font-size: 0.875rem; color: var(--ink-2); }
  p { margin: 0 0 0.6em; text-wrap: pretty; }
  p:last-child, h1:last-child, h2:last-child, h3:last-child { margin-bottom: 0; }
  small { font-size: 0.82rem; color: var(--ink-2); }
  a { color: var(--blue); text-decoration: none; }
  a:hover { text-decoration: underline; }
  hr { border: 0; border-top: 1px solid var(--hairline); margin: 12px 0; }
  code {
    font-family: var(--font-mono);
    font-size: 0.88em;
    padding: 0.1em 0.35em;
    border-radius: 5px;
    background: var(--subtle);
    color: var(--ink-strong);
    text-autospace: no-autospace;
  }
  pre {
    margin: 0;
    padding: 10px 12px;
    border-radius: var(--radius);
    background: var(--subtle);
    border: 1px solid var(--hairline);
    overflow-x: auto;
    font-family: var(--font-mono);
    font-size: 0.85rem;
    line-height: 1.5;
    text-autospace: no-autospace;
  }
  pre code { padding: 0; background: transparent; font-size: inherit; }
  blockquote {
    margin: 0 0 0.6em;
    padding: 2px 0 2px 12px;
    border-left: 2px solid var(--hairline-strong);
    color: var(--ink-2);
  }

  /* Native interactive controls */
  label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 0.86rem;
    color: var(--ink-2);
  }
  button {
    appearance: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-height: 30px;
    padding: 4px 11px;
    border: 1px solid var(--hairline-strong);
    border-radius: 7px;
    background: var(--card);
    color: var(--ink-strong);
    font: inherit;
    font-size: 0.86rem;
    font-weight: 500;
    line-height: 1.25;
    cursor: pointer;
    transition: background-color 120ms ease, border-color 120ms ease, transform 80ms ease;
  }
  button:hover:not(:disabled) {
    background: var(--hover);
    border-color: var(--ink-3);
  }
  button:active:not(:disabled) { transform: scale(0.985); }
  button:disabled { opacity: 0.45; cursor: not-allowed; }
  button[data-variant="primary"], .ui-btn-primary {
    background: var(--primary);
    border-color: transparent;
    color: var(--primary-foreground);
  }
  button[data-variant="primary"]:hover:not(:disabled), .ui-btn-primary:hover:not(:disabled) {
    filter: brightness(0.94);
    background: var(--primary);
    border-color: transparent;
  }
  button[data-variant="ghost"], .ui-btn-ghost {
    background: transparent;
    border-color: transparent;
    color: var(--ink-2);
  }
  button[data-variant="ghost"]:hover:not(:disabled), .ui-btn-ghost:hover:not(:disabled) {
    background: var(--hover);
    border-color: transparent;
    color: var(--ink-strong);
  }

  input:not([type="range"]):not([type="checkbox"]):not([type="radio"]):not([type="color"]),
  select,
  textarea {
    min-height: 30px;
    padding: 5px 9px;
    border: 1px solid var(--input);
    border-radius: 7px;
    background: var(--card);
    color: var(--ink-strong);
    font: inherit;
    font-size: 0.875rem;
    line-height: 1.35;
    transition: border-color 120ms ease, box-shadow 120ms ease;
  }
  textarea { min-height: 72px; resize: vertical; }
  input:focus-visible, select:focus-visible, textarea:focus-visible, button:focus-visible, summary:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--ring) 55%, transparent);
    outline-offset: 1px;
  }
  input[type="checkbox"], input[type="radio"] {
    accent-color: var(--primary);
    width: 15px;
    height: 15px;
    margin: 0;
    cursor: pointer;
  }

  /* Clean slider */
  input[type="range"] {
    -webkit-appearance: none;
    appearance: none;
    width: 100%;
    height: 20px;
    background: transparent;
    cursor: pointer;
    margin: 0;
  }
  input[type="range"]::-webkit-slider-runnable-track {
    height: 4px;
    border-radius: 999px;
    background: var(--hairline-strong);
  }
  input[type="range"]::-webkit-slider-thumb {
    -webkit-appearance: none;
    appearance: none;
    width: 14px;
    height: 14px;
    margin-top: -5px;
    border-radius: 50%;
    background: var(--primary);
    border: 2px solid var(--paper);
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.24);
    transition: transform 120ms ease;
  }
  input[type="range"]:hover::-webkit-slider-thumb { transform: scale(1.1); }
  input[type="range"]::-moz-range-track {
    height: 4px;
    border-radius: 999px;
    background: var(--hairline-strong);
  }
  input[type="range"]::-moz-range-thumb {
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: var(--primary);
    border: 2px solid var(--paper);
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.24);
  }

  /* Progress & details */
  progress {
    -webkit-appearance: none;
    appearance: none;
    width: 100%;
    height: 6px;
    border: 0;
    border-radius: 999px;
    overflow: hidden;
    background: var(--subtle);
  }
  progress::-webkit-progress-bar { background: var(--subtle); border-radius: 999px; }
  progress::-webkit-progress-value { background: var(--primary); border-radius: 999px; }
  progress::-moz-progress-bar { background: var(--primary); border-radius: 999px; }

  details {
    border: 1px solid var(--hairline);
    border-radius: var(--radius);
    padding: 8px 12px;
    background: var(--card);
  }
  summary {
    cursor: pointer;
    font-weight: 500;
    color: var(--ink-strong);
    list-style-position: outside;
  }

  /* Clean hairline table (no zebra striping) */
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.875rem;
    font-variant-numeric: tabular-nums;
  }
  th, td {
    padding: 7px 10px;
    text-align: left;
    border-bottom: 1px solid var(--hairline);
    vertical-align: middle;
  }
  th {
    font-size: 0.78rem;
    font-weight: 500;
    color: var(--ink-3);
    white-space: nowrap;
  }
  tbody tr:last-child td { border-bottom: 0; }
  tbody tr:hover { background: var(--hover); }

  /* Optional semantic layout & widget primitives */
  .ui-card {
    background: var(--card);
    border: 1px solid var(--hairline);
    border-radius: 10px;
    padding: 14px 16px;
  }
  .ui-surface {
    background: var(--subtle);
    border-radius: 10px;
    padding: 12px 14px;
  }
  .ui-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 10px;
  }
  .ui-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .ui-stack {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .ui-kpi {
    display: flex;
    flex-direction: column;
    gap: 3px;
    background: var(--card);
    border: 1px solid var(--hairline);
    border-radius: 10px;
    padding: 12px 14px;
  }
  .ui-kpi-label {
    font-size: 0.78rem;
    color: var(--ink-3);
  }
  .ui-kpi-value {
    font-size: 1.4rem;
    font-weight: 600;
    letter-spacing: -0.02em;
    line-height: 1.2;
    color: var(--ink-strong);
    font-variant-numeric: tabular-nums;
  }
  .ui-kpi-sub {
    font-size: 0.78rem;
    color: var(--ink-2);
  }
  .ui-tabs {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 3px;
    border-radius: 8px;
    background: var(--subtle);
  }
  .ui-tab {
    min-height: 26px;
    padding: 3px 10px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--ink-2);
    font-size: 0.82rem;
    font-weight: 500;
  }
  .ui-tab:hover:not(:disabled) {
    background: transparent;
    color: var(--ink-strong);
  }
  .ui-tab[aria-selected="true"], .ui-tab.is-active {
    background: var(--paper);
    color: var(--ink-strong);
    box-shadow: 0 1px 2px rgba(15, 15, 15, 0.08);
  }
  .ui-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--subtle);
    color: var(--ink-2);
    font-size: 0.76rem;
    font-weight: 500;
    line-height: 1.4;
    white-space: nowrap;
  }
  .ui-pill[data-tone="blue"] { background: var(--blue-tint); color: var(--blue); }
  .ui-pill[data-tone="green"] { background: var(--green-tint); color: var(--green); }
  .ui-pill[data-tone="amber"] { background: var(--amber-tint); color: var(--amber); }
  .ui-pill[data-tone="danger"] { background: var(--danger-tint); color: var(--danger); }
  .ui-muted { color: var(--ink-2); }
  .ui-mono { font-family: var(--font-mono); }
  .ui-num { font-variant-numeric: tabular-nums; }

  /* Quiet hover-revealed scrollbars on fine-pointer desktop only (preserve native overlay scrollbars on touch). */
  @property --scrollbar-shown { syntax: "<color>"; inherits: false; initial-value: transparent; }
  @media (hover: hover) and (pointer: fine) {
    *:hover { --scrollbar-shown: var(--scrollbar-thumb); }
    ::-webkit-scrollbar, *::-webkit-scrollbar { width: 8px; height: 8px; }
    ::-webkit-scrollbar-track, ::-webkit-scrollbar-corner,
    *::-webkit-scrollbar-track, *::-webkit-scrollbar-corner { background: transparent; }
    ::-webkit-scrollbar-button, *::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
    ::-webkit-scrollbar-thumb, *::-webkit-scrollbar-thumb {
      --scrollbar-shown: inherit;
      background-color: var(--scrollbar-shown);
      background-clip: content-box;
      border: 2px solid transparent;
      border-radius: 999px;
      min-height: 32px;
      min-width: 32px;
    }
    ::-webkit-scrollbar-thumb:hover, *::-webkit-scrollbar-thumb:hover { background-color: var(--scrollbar-thumb-hover); border-width: 1px; }
    ::-webkit-scrollbar-thumb:active, *::-webkit-scrollbar-thumb:active { background-color: var(--scrollbar-thumb-active); border-width: 1px; }
    @supports not selector(::-webkit-scrollbar) {
      * { scrollbar-width: thin; scrollbar-color: transparent transparent; }
      *:hover { scrollbar-color: var(--scrollbar-thumb) transparent; }
    }
  }
}`;

export function buildSandboxedSrcDoc(
  rawHtml: string,
  frameId: string,
  theme: "dark" | "light",
): string {
  const prelude = `<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${IFRAME_CSP}">
<style id="clowder-theme-vars">${buildThemeCss(theme)}</style>
<style id="clowder-base-preset">
${SANDBOX_BASE_STYLE}
</style>
<script>
${buildVisualBridgeScript(frameId)}
</script>`;

  const trimmed = rawHtml.trim();
  if (/<head[\s>]/i.test(trimmed)) {
    return trimmed.replace(/<head([^>]*)>/i, (_m, attrs: string) => `<head${attrs}>\n${prelude}\n`);
  }
  if (/<html[\s>]/i.test(trimmed)) {
    return trimmed.replace(
      /<html([^>]*)>/i,
      (_m, attrs: string) => `<html${attrs}><head>\n${prelude}\n</head>`,
    );
  }
  return `<!doctype html><html><head>\n${prelude}\n</head><body>\n${trimmed}\n</body></html>`;
}
