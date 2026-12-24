import { AlertTriangle, Code2, Eye, Send } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import {
  buildVisualBridgeScript,
  formatVisualResourceNotice,
  type VisualResourceNotice,
} from "./htmlVisualFallback";

export const INLINE_HEIGHT_LIMIT = 320;

const IFRAME_CSP =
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
  --ink-strong: #f4f3ef;
  --ink: #dcdad6;
  --ink-2: #b4b1ab;
  --ink-3: #83807a;
  --hairline: rgba(255, 255, 255, 0.1);
  --hairline-strong: rgba(255, 255, 255, 0.18);
  --blue: #3b93ec;
  --green: #4dab9a;
  --amber: #e6a944;
  --danger: #ff7369;
  --font-body: "Noto Sans SC Variable", "Noto Sans SC", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --font-code: "Noto Sans Mono Variable", "Noto Sans Mono", ui-monospace, "SF Mono", "SFMono-Regular", Menlo, "Cascadia Mono", Consolas, "Noto Sans SC Variable", "Noto Sans SC", monospace;

  /* Orca & shadcn compatible aliases */
  --background: #1c1c1b;
  --foreground: #dcdad6;
  --card: #242422;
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
  --subtle: #f7f7f5;
  --elevated: #ffffff;
  --ink-strong: #171715;
  --ink: #37352f;
  --ink-2: rgba(55, 53, 47, 0.65);
  --ink-3: rgba(55, 53, 47, 0.45);
  --hairline: rgba(55, 53, 47, 0.1);
  --hairline-strong: rgba(55, 53, 47, 0.18);
  --blue: #2383e2;
  --green: #0f7b6c;
  --amber: #c47f17;
  --danger: #d94343;
  --font-body: "Noto Sans SC Variable", "Noto Sans SC", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --font-code: "Noto Sans Mono Variable", "Noto Sans Mono", ui-monospace, "SF Mono", "SFMono-Regular", Menlo, "Cascadia Mono", Consolas, "Noto Sans SC Variable", "Noto Sans SC", monospace;

  /* Orca & shadcn compatible aliases */
  --background: #ffffff;
  --foreground: #37352f;
  --card: #f7f7f5;
  --card-foreground: #171715;
  --popover: #ffffff;
  --popover-foreground: #171715;
  --primary: #1d72c8;
  --primary-foreground: #ffffff;
  --secondary: #f2f2ef;
  --secondary-foreground: #37352f;
  --muted: #f7f7f5;
  --muted-foreground: rgba(55, 53, 47, 0.6);
  --accent: rgba(55, 53, 47, 0.06);
  --accent-foreground: #171715;
  --destructive: #d94343;
  --destructive-foreground: #ffffff;
  --border: rgba(55, 53, 47, 0.11);
  --input: rgba(55, 53, 47, 0.14);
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
  return theme === "dark" ? DARK_THEME_CSS : LIGHT_THEME_CSS;
}

const SANDBOX_BASE_STYLE = `*, *::before, *::after { box-sizing: border-box; }
html {
  margin: 0;
  padding: 0;
  height: auto;
  background: transparent;
}
body {
  display: flow-root;
  margin: 0;
  padding: 0;
  height: auto;
  background: transparent;
  color: var(--foreground);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.55;
  overflow-x: auto;
}
::-webkit-scrollbar,
*::-webkit-scrollbar {
  width: 8px;
  height: 8px;
}
::-webkit-scrollbar-track,
::-webkit-scrollbar-corner,
*::-webkit-scrollbar-track,
*::-webkit-scrollbar-corner {
  background: transparent;
}
::-webkit-scrollbar-button,
*::-webkit-scrollbar-button {
  display: none;
  width: 0;
  height: 0;
}
::-webkit-scrollbar-thumb,
*::-webkit-scrollbar-thumb {
  background-color: var(--scrollbar-thumb);
  background-clip: content-box;
  border: 2px solid transparent;
  border-radius: 999px;
  min-height: 32px;
  min-width: 32px;
}
::-webkit-scrollbar-thumb:hover,
*::-webkit-scrollbar-thumb:hover {
  background-color: var(--scrollbar-thumb-hover);
  border-width: 1px;
}
::-webkit-scrollbar-thumb:active,
*::-webkit-scrollbar-thumb:active {
  background-color: var(--scrollbar-thumb-active);
  border-width: 1px;
}
@supports not selector(::-webkit-scrollbar) {
  * {
    scrollbar-width: thin;
    scrollbar-color: var(--scrollbar-thumb) transparent;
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
<style>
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

export function VisualResourceNoticeBar({
  notice,
  onViewSource,
}: {
  notice: VisualResourceNotice;
  onViewSource: () => void;
}) {
  const { L, resolvedLocale } = useI18n();
  return (
    <div className="md-visual-notice" role="status" aria-live="polite">
      <span className="md-visual-notice-icon" aria-hidden="true">
        <AlertTriangle size={12} />
      </span>
      <span className="md-visual-notice-text">
        {formatVisualResourceNotice(notice, resolvedLocale)}
      </span>
      <button
        type="button"
        className="md-head-btn md-visual-notice-btn"
        onClick={onViewSource}
        title={L("查看安全源码", "View safe source")}
      >
        <Code2 size={12} />
        <span>{L("查看源码", "View source")}</span>
      </button>
    </div>
  );
}

export function HtmlVisualSourceToggleBtn({
  hasHostToggle,
  showSource,
  onSwitchToHostSource,
  onToggleInlineSource,
}: {
  hasHostToggle: boolean;
  showSource: boolean;
  onSwitchToHostSource: () => void;
  onToggleInlineSource: () => void;
}) {
  const { L } = useI18n();
  if (hasHostToggle) {
    return (
      <button
        type="button"
        className="md-head-btn"
        onClick={onSwitchToHostSource}
        title={L("查看源码", "View source")}
      >
        <Code2 size={12} />
        <span>{L("源码", "Source")}</span>
      </button>
    );
  }
  return (
    <button
      type="button"
      className={`md-head-btn${showSource ? " is-active" : ""}`}
      onClick={onToggleInlineSource}
      title={showSource ? L("查看视图", "View preview") : L("查看源码", "View source")}
    >
      {showSource ? <Eye size={12} /> : <Code2 size={12} />}
      <span>{showSource ? L("预览", "Preview") : L("源码", "Source")}</span>
    </button>
  );
}

export function HtmlVisualPendingSendBar({
  pendingSendText,
  onSendNow,
  onKeepDraft,
}: {
  pendingSendText: string;
  onSendNow: () => void;
  onKeepDraft: () => void;
}) {
  const { L } = useI18n();
  const preview =
    pendingSendText.length > 56 ? `${pendingSendText.slice(0, 56)}…` : pendingSendText;
  return (
    <div className="md-visual-confirm">
      <span className="md-visual-confirm-text" title={pendingSendText}>
        {L(`已填入输入框：“${preview}”`, `Inserted into composer: “${preview}”`)}
      </span>
      <div className="md-visual-confirm-btns">
        <button type="button" className="md-confirm-send" onClick={onSendNow}>
          <Send size={11} />
          <span>{L("立即发送", "Send now")}</span>
        </button>
        <button type="button" className="md-head-btn" onClick={onKeepDraft}>
          {L("仅保留", "Keep draft")}
        </button>
      </div>
    </div>
  );
}
