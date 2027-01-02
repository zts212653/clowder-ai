import { Check, Code2, Copy, Download, Eye, Maximize2 } from "lucide-react";
import { memo, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { getFonts, resolveFontBodyStack, subscribeFonts } from "../../lib/fontPrefs";
import { useI18n } from "../../lib/i18n";
import { SvgInlineFrame, SvgZoomLightbox, downloadSvgFile } from "./MediaLightbox";
import { prepareSvgForCanvas } from "./svgNormalize";

interface MermaidBlockProps {
  code: string;
  streaming?: boolean;
}

let mermaidPromise: Promise<typeof import("mermaid")> | null = null;
function loadMermaid() {
  if (!mermaidPromise) {
    mermaidPromise = import("mermaid");
  }
  return mermaidPromise;
}

// Mermaid mutates global singleton config and temporary DOM nodes during render(),
// so concurrent MermaidBlock mounts must be serialized.
let mermaidRenderQueue: Promise<unknown> = Promise.resolve();
function enqueueMermaidRender<T>(task: () => Promise<T>): Promise<T> {
  const run = mermaidRenderQueue.then(task, task);
  mermaidRenderQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

const MAX_MERMAID_SVG_CACHE = 64;
const mermaidSvgCache = new Map<string, string>();
function cacheMermaidSvg(key: string, svg: string) {
  mermaidSvgCache.delete(key);
  mermaidSvgCache.set(key, svg);
  if (mermaidSvgCache.size > MAX_MERMAID_SVG_CACHE) {
    const oldest = mermaidSvgCache.keys().next().value;
    if (oldest !== undefined) mermaidSvgCache.delete(oldest);
  }
}

// Keep Mermaid's temporary measurement DOM out of document flow so non-overlay
// desktop scrollbars (Windows) never flash and shrink the root viewport.
function createOffscreenMermaidHost(): HTMLDivElement | undefined {
  if (typeof document === "undefined" || !document.body) return undefined;
  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText =
    "position:fixed;inset:0;overflow:hidden;visibility:hidden;pointer-events:none;";
  document.body.appendChild(host);
  return host;
}

function getResolvedTheme(): "dark" | "light" {
  if (typeof document === "undefined") return "light";
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

const MERMAID_DARK_THEME_VARS = {
  background: "transparent",
  primaryColor: "#262c36",
  primaryTextColor: "#ecebe6",
  primaryBorderColor: "#3f4958",
  lineColor: "#8b949e",
  secondaryColor: "#242422",
  tertiaryColor: "#1e1e1d",
  clusterBkg: "#1e2024",
  edgeLabelBackground: "#1b1c1f",
};

const MERMAID_LIGHT_THEME_VARS = {
  background: "transparent",
  primaryColor: "#f3f6fb",
  primaryTextColor: "#1f1e1b",
  primaryBorderColor: "#c8d5e8",
  lineColor: "#6e6c66",
  secondaryColor: "#f7f7f5",
  tertiaryColor: "#fbfbfa",
  clusterBkg: "#f7f7f5",
  edgeLabelBackground: "#ffffff",
};

async function renderMermaidSvg(
  id: string,
  trimmedCode: string,
  theme: "dark" | "light",
  fontFamily: string,
): Promise<string> {
  const mod = await loadMermaid();
  const mermaid = mod.default;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    theme: theme === "dark" ? "dark" : "neutral",
    fontFamily,
    themeVariables: theme === "dark" ? MERMAID_DARK_THEME_VARS : MERMAID_LIGHT_THEME_VARS,
  });
  const host = createOffscreenMermaidHost();
  try {
    const result = await mermaid.render(id, trimmedCode, host);
    return result.svg;
  } finally {
    host?.remove();
  }
}

function MermaidBlockHeader({
  streaming,
  hasSvg,
  error,
  mode,
  copied,
  onToggleMode,
  onOpenZoom,
  onDownloadSvg,
  onCopy,
}: {
  streaming: boolean;
  hasSvg: boolean;
  error: string | null;
  mode: "preview" | "source";
  copied: boolean;
  onToggleMode: () => void;
  onOpenZoom: () => void;
  onDownloadSvg: () => void;
  onCopy: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="md-block-head">
      <span className="md-block-lang">
        Mermaid
        {streaming
          ? L(" · 生成中…", " · Generating…")
          : error
            ? L(" · 源码回退", " · Source fallback")
            : ""}
      </span>
      <div className="md-block-actions">
        {!streaming && hasSvg && !error && (
          <>
            <button
              type="button"
              className={`md-head-btn${mode === "preview" ? " is-active" : ""}`}
              onClick={onToggleMode}
              title={mode === "preview" ? L("查看源码", "View source") : L("查看图表", "View diagram")}
            >
              {mode === "preview" ? <Code2 size={12} /> : <Eye size={12} />}
              <span>{mode === "preview" ? L("源码", "Source") : L("图表", "Diagram")}</span>
            </button>
            <button
              type="button"
              className="md-head-btn"
              onClick={onOpenZoom}
              title={L("全屏放大", "Fullscreen")}
            >
              <Maximize2 size={12} />
            </button>
            <button
              type="button"
              className="md-head-btn"
              onClick={onDownloadSvg}
              title={L("导出 SVG", "Export SVG")}
            >
              <Download size={12} />
            </button>
          </>
        )}
        <button
          type="button"
          className={`md-head-btn${copied ? " is-copied" : ""}`}
          onClick={onCopy}
          title={copied ? L("已复制", "Copied") : L("复制源码", "Copy source")}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? L("已复制", "Copied") : L("复制", "Copy")}</span>
        </button>
      </div>
    </div>
  );
}

function useMermaidSvg(code: string, streaming: boolean, reactId: string) {
  const [theme, setTheme] = useState<"dark" | "light">(getResolvedTheme);
  const bodyFamily = useSyncExternalStore(
    subscribeFonts,
    () => getFonts().bodyFamily,
    () => getFonts().bodyFamily,
  );
  const fontFamily = resolveFontBodyStack(bodyFamily);
  const trimmed = code.trim();
  const cacheKey = !streaming && trimmed ? `${theme}\0${fontFamily}\0${trimmed}` : "";
  const cachedSvg = cacheKey ? (mermaidSvgCache.get(cacheKey) ?? "") : "";
  const [svg, setSvg] = useState<string>(() => cachedSvg);
  const [error, setError] = useState<string | null>(null);
  const renderCountRef = useRef(0);

  // Sync with live light/dark theme changes.
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(getResolvedTheme()));
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (streaming) return;
    if (!trimmed) {
      setSvg("");
      setError(null);
      return;
    }
    if (cachedSvg) {
      setSvg(cachedSvg);
      setError(null);
      return;
    }

    let cancelled = false;
    const seq = ++renderCountRef.current;

    void enqueueMermaidRender(async () => {
      if (cancelled) return;
      const existing = mermaidSvgCache.get(cacheKey);
      if (existing) {
        setSvg(existing);
        setError(null);
        return;
      }
      const id = `clowder-mmd-${reactId}-${seq}`;
      try {
        const rendered = await renderMermaidSvg(id, trimmed, theme, fontFamily);
        cacheMermaidSvg(cacheKey, rendered);
        if (!cancelled) {
          setSvg(rendered);
          setError(null);
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    });

    return () => {
      cancelled = true;
    };
  }, [cacheKey, cachedSvg, trimmed, streaming, theme, fontFamily, reactId]);

  return { svg: cachedSvg || svg, error };
}

export const MermaidBlock = memo(function MermaidBlock({ code, streaming = false }: MermaidBlockProps) {
  const { L } = useI18n();
  const reactId = useId().replace(/[^a-zA-Z0-9]/g, "");
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const [copied, setCopied] = useState(false);
  const [zoomOpen, setZoomOpen] = useState(false);
  const { svg, error } = useMermaidSvg(code, streaming, reactId);

  const inlineSvg = useMemo(
    () => prepareSvgForCanvas(svg, { idSuffix: `-${reactId}` }),
    [svg, reactId],
  );
  const zoomSvg = useMemo(
    () => (zoomOpen && svg ? prepareSvgForCanvas(svg, { idSuffix: `-${reactId}-zoom` }) : null),
    [svg, zoomOpen, reactId],
  );

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };
  const handleDownloadSvg = () => downloadSvgFile(svg, "diagram.svg");
  const handleCanvasClick = () => {
    const sel = window.getSelection()?.toString();
    if (sel && sel.trim().length > 0) return;
    setZoomOpen(true);
  };

  const showingPreview = !streaming && mode === "preview" && Boolean(svg) && !error;

  return (
    <div className="md-rich-block" data-code-lang="mermaid">
      <MermaidBlockHeader
        streaming={streaming}
        hasSvg={Boolean(svg)}
        error={error}
        mode={mode}
        copied={copied}
        onToggleMode={() => setMode((m) => (m === "preview" ? "source" : "preview"))}
        onOpenZoom={() => setZoomOpen(true)}
        onDownloadSvg={handleDownloadSvg}
        onCopy={handleCopy}
      />

      {showingPreview ? (
        <SvgInlineFrame
          className="md-mermaid-canvas"
          html={inlineSvg.html}
          width={inlineSvg.width}
          height={inlineSvg.height}
          onClick={handleCanvasClick}
        />
      ) : (
        <pre className="md-code-pre">
          <code>{code}</code>
        </pre>
      )}

      {error && !streaming && mode === "preview" && (
        <div className="md-block-warn">
          {L("图表语法暂无法解析，已显示源码", "Unable to parse diagram syntax — showing source instead")}
        </div>
      )}

      {zoomOpen && zoomSvg && (
        <SvgZoomLightbox
          title={L("Mermaid 图表", "Mermaid Diagram")}
          svg={zoomSvg}
          onDownload={handleDownloadSvg}
          onClose={() => setZoomOpen(false)}
        />
      )}
    </div>
  );
});
