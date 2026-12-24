import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import cmakeLang from "highlight.js/lib/languages/cmake";
import dartLang from "highlight.js/lib/languages/dart";
import dockerfileLang from "highlight.js/lib/languages/dockerfile";
import elixirLang from "highlight.js/lib/languages/elixir";
import httpLang from "highlight.js/lib/languages/http";
import latexLang from "highlight.js/lib/languages/latex";
import nginxLang from "highlight.js/lib/languages/nginx";
import nixLang from "highlight.js/lib/languages/nix";
import powershellLang from "highlight.js/lib/languages/powershell";
import protobufLang from "highlight.js/lib/languages/protobuf";
import { Check, ChevronDown, ChevronUp, Code2, Copy, Download, Eye, Maximize2 } from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";
import { useI18n } from "../../lib/i18n";
import { HtmlVisualFrame } from "./HtmlVisualFrame";
import { SvgInlineFrame, SvgZoomLightbox, downloadSvgFile } from "./MediaLightbox";
import { MermaidBlock } from "./MermaidBlock";
import { prepareSvgForCanvas } from "./svgNormalize";

hljs.registerLanguage("cmake", cmakeLang);
hljs.registerLanguage("dart", dartLang);
hljs.registerLanguage("dockerfile", dockerfileLang);
hljs.registerLanguage("elixir", elixirLang);
hljs.registerLanguage("http", httpLang);
hljs.registerLanguage("latex", latexLang);
hljs.registerLanguage("nginx", nginxLang);
hljs.registerLanguage("nix", nixLang);
hljs.registerLanguage("powershell", powershellLang);
hljs.registerLanguage("protobuf", protobufLang);

interface CodeBlockProps {
  className?: string;
  meta?: string;
  code: string;
  topicId?: string;
  streaming?: boolean;
  disableHtmlPreview?: boolean;
  onFillComposer?: (text: string) => void;
  onSendPrompt?: (text: string) => void;
}

const COLLAPSE_LINE_THRESHOLD = 32;

function parseLanguage(className?: string, meta?: string): { lang: string; isPreviewHint: boolean } {
  const m = className?.match(/language-([^\s]+)/);
  const rawLang = (m?.[1] ?? "").toLowerCase();
  const metaLower = (meta ?? "").toLowerCase();
  const isPreviewHint =
    rawLang === "html-preview" ||
    rawLang === "html-interactive" ||
    rawLang === "artifact-html" ||
    ((rawLang === "html" || rawLang === "htm") &&
      /\b(preview|interactive|live|widget|render)\b/.test(metaLower));
  const lang =
    rawLang === "html-preview" || rawLang === "html-interactive" || rawLang === "artifact-html"
      ? "html"
      : rawLang;
  return { lang, isPreviewHint };
}

function highlightCode(code: string, lang: string): string {
  try {
    if (lang && hljs.getLanguage(lang)) {
      return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
    }
  } catch {
    // fall through to escaped plain text
  }
  return code
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function SvgBlockHeader({
  streaming,
  hasSvg,
  mode,
  copied,
  onToggleMode,
  onZoom,
  onDownload,
  onCopy,
}: {
  streaming?: boolean;
  hasSvg: boolean;
  mode: "preview" | "source";
  copied: boolean;
  onToggleMode: () => void;
  onZoom: () => void;
  onDownload: () => void;
  onCopy: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="md-block-head">
      <span className="md-block-lang">
        SVG{streaming ? L(" · 生成中…", " · Generating…") : ""}
      </span>
      <div className="md-block-actions">
        {!streaming && hasSvg && (
          <>
            <button
              type="button"
              className={`md-head-btn${mode === "preview" ? " is-active" : ""}`}
              onClick={onToggleMode}
            >
              {mode === "preview" ? <Code2 size={12} /> : <Eye size={12} />}
              <span>{mode === "preview" ? L("源码", "Source") : L("预览", "Preview")}</span>
            </button>
            <button
              type="button"
              className="md-head-btn"
              onClick={onZoom}
              title={L("全屏放大", "Fullscreen")}
            >
              <Maximize2 size={12} />
            </button>
            <button
              type="button"
              className="md-head-btn"
              onClick={onDownload}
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
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? L("已复制", "Copied") : L("复制", "Copy")}</span>
        </button>
      </div>
    </div>
  );
}

function SvgBlock({ code, streaming }: { code: string; streaming?: boolean }) {
  const { L } = useI18n();
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const [copied, setCopied] = useState(false);
  const [zoomOpen, setZoomOpen] = useState(false);

  const sanitizedSvg = useMemo(() => {
    if (streaming || !code.trim()) return "";
    return DOMPurify.sanitize(code, {
      USE_PROFILES: { svg: true, svgFilters: true },
      FORBID_TAGS: ["script", "foreignObject"],
    });
  }, [code, streaming]);

  const inlineSvg = useMemo(() => prepareSvgForCanvas(sanitizedSvg), [sanitizedSvg]);
  const zoomSvg = useMemo(
    () => (zoomOpen && sanitizedSvg ? prepareSvgForCanvas(sanitizedSvg, { idSuffix: "-zoom" }) : null),
    [sanitizedSvg, zoomOpen],
  );

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };

  const handleDownloadSvg = () => {
    downloadSvgFile(sanitizedSvg, "graphic.svg");
  };

  const handleCanvasClick = () => {
    const sel = window.getSelection()?.toString();
    if (sel && sel.trim().length > 0) return;
    setZoomOpen(true);
  };

  const showPreview = !streaming && mode === "preview" && Boolean(sanitizedSvg);

  return (
    <div className="md-rich-block">
      <SvgBlockHeader
        streaming={streaming}
        hasSvg={Boolean(sanitizedSvg)}
        mode={mode}
        copied={copied}
        onToggleMode={() => setMode((m) => (m === "preview" ? "source" : "preview"))}
        onZoom={() => setZoomOpen(true)}
        onDownload={handleDownloadSvg}
        onCopy={handleCopy}
      />

      {showPreview ? (
        <SvgInlineFrame
          className="md-svg-canvas"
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

      {zoomOpen && zoomSvg && (
        <SvgZoomLightbox
          title={L("SVG 预览", "SVG Preview")}
          svg={zoomSvg}
          onDownload={handleDownloadSvg}
          onClose={() => setZoomOpen(false)}
        />
      )}
    </div>
  );
}

function DiffBlock({ code }: { code: string }) {
  const { L } = useI18n();
  const [copied, setCopied] = useState(false);
  const lines = useMemo(() => code.replace(/\n$/, "").split("\n"), [code]);
  const [expanded, setExpanded] = useState(lines.length <= COLLAPSE_LINE_THRESHOLD);

  const visibleLines = expanded ? lines : lines.slice(0, COLLAPSE_LINE_THRESHOLD);
  const isCollapsible = lines.length > COLLAPSE_LINE_THRESHOLD;

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };

  return (
    <div className="md-code-block">
      <div className="md-block-head">
        <span className="md-block-lang">
          {L(
            `diff · ${lines.length} 行`,
            `diff · ${lines.length} ${lines.length === 1 ? "line" : "lines"}`,
          )}
        </span>
        <div className="md-block-actions">
          <button
            type="button"
            className={`md-head-btn${copied ? " is-copied" : ""}`}
            onClick={handleCopy}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? L("已复制", "Copied") : L("复制", "Copy")}</span>
          </button>
        </div>
      </div>
      <div className="md-diff-body">
        {visibleLines.map((line, i) => {
          let cls = "md-diff-line";
          if (line.startsWith("+++") || line.startsWith("---")) cls += " is-meta";
          else if (line.startsWith("@@")) cls += " is-hunk";
          else if (line.startsWith("+")) cls += " is-add";
          else if (line.startsWith("-")) cls += " is-del";
          return (
            <div className={cls} key={i}>
              {line || " "}
            </div>
          );
        })}
      </div>
      {isCollapsible && (
        <button
          type="button"
          className="md-code-fold-btn"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          <span>
            {expanded
              ? L("收起代码", "Collapse code")
              : L(`展开全部 ${lines.length} 行`, `Show all ${lines.length} lines`)}
          </span>
        </button>
      )}
    </div>
  );
}

function CodeBlockFoldButton({
  expanded,
  lineCount,
  onToggle,
}: {
  expanded: boolean;
  lineCount: number;
  onToggle: () => void;
}) {
  const { L } = useI18n();
  return (
    <button type="button" className="md-code-fold-btn" onClick={onToggle}>
      {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
      <span>
        {expanded
          ? L("收起代码", "Collapse code")
          : L(`展开全部 ${lineCount} 行`, `Show all ${lineCount} lines`)}
      </span>
    </button>
  );
}

function CodeBlockSourceView({
  lang,
  isHtml,
  isPreviewHint,
  disableHtmlPreview,
  streaming,
  copied,
  isCollapsible,
  expanded,
  lineCount,
  highlighted,
  onPreviewHtml,
  onCopy,
  onToggleExpand,
}: {
  lang: string;
  isHtml: boolean;
  isPreviewHint: boolean;
  disableHtmlPreview: boolean;
  streaming: boolean;
  copied: boolean;
  isCollapsible: boolean;
  expanded: boolean;
  lineCount: number;
  highlighted: string;
  onPreviewHtml: () => void;
  onCopy: () => void;
  onToggleExpand: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="md-code-block">
      <div className="md-block-head">
        <span className="md-block-lang">
          {lang || "text"}
          {!disableHtmlPreview && isHtml && isPreviewHint && streaming ? L(" · 生成交互视图中…", " · Generating preview…") : ""}
        </span>
        <div className="md-block-actions">
          {!disableHtmlPreview && isHtml && !streaming && (
            <button
              type="button"
              className="md-head-btn"
              onClick={onPreviewHtml}
              title={L("在沙箱中交互预览", "Interactive sandbox preview")}
            >
              <Eye size={12} />
              <span>{L("预览", "Preview")}</span>
            </button>
          )}
          <button
            type="button"
            className={`md-head-btn${copied ? " is-copied" : ""}`}
            onClick={onCopy}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? L("已复制", "Copied") : L("复制", "Copy")}</span>
          </button>
        </div>
      </div>
      <div className={`md-code-scroll${isCollapsible && !expanded ? " is-collapsed" : ""}`}>
        <pre className="md-code-pre">
          <code
            className={lang ? `hljs language-${lang}` : "hljs"}
            dangerouslySetInnerHTML={{ __html: highlighted }}
          />
        </pre>
      </div>
      {isCollapsible && (
        <CodeBlockFoldButton expanded={expanded} lineCount={lineCount} onToggle={onToggleExpand} />
      )}
    </div>
  );
}

export const CodeBlock = memo(function CodeBlock({
  className,
  meta,
  code,
  topicId,
  streaming = false,
  disableHtmlPreview = false,
  onFillComposer,
  onSendPrompt,
}: CodeBlockProps) {
  const { L } = useI18n();
  const { lang, isPreviewHint } = parseLanguage(className, meta);
  const [htmlPreviewMode, setHtmlPreviewMode] = useState<boolean>(
    !disableHtmlPreview && isPreviewHint,
  );
  const [copied, setCopied] = useState(false);

  const normalized = code.replace(/\n$/, "");
  const lineCount = useMemo(() => (normalized ? normalized.split("\n").length : 0), [normalized]);
  const [expanded, setExpanded] = useState(lineCount <= COLLAPSE_LINE_THRESHOLD);

  useEffect(() => {
    if (disableHtmlPreview) setHtmlPreviewMode(false);
    else if (isPreviewHint) setHtmlPreviewMode(true);
  }, [disableHtmlPreview, isPreviewHint]);

  const isHtml = lang === "html" || lang === "htm";
  const showHtmlPreview = !disableHtmlPreview && isHtml && htmlPreviewMode && !streaming;
  const isSpecialBlock =
    lang === "mermaid" ||
    lang === "svg" ||
    lang === "diff" ||
    lang === "patch" ||
    showHtmlPreview;

  // Keep all hooks above early returns so streaming language changes (e.g. ``` -> ```mermaid)
  // and HTML preview/source toggles never violate React's Rules of Hooks (#300 / #310).
  const highlighted = useMemo(
    () => (isSpecialBlock ? "" : highlightCode(normalized, lang)),
    [isSpecialBlock, normalized, lang],
  );

  if (lang === "mermaid") return <MermaidBlock code={normalized} streaming={streaming} />;
  if (lang === "svg") return <SvgBlock code={normalized} streaming={streaming} />;
  if (lang === "diff" || lang === "patch") return <DiffBlock code={normalized} />;

  if (showHtmlPreview) {
    return (
      <HtmlVisualFrame
        html={normalized}
        topicId={topicId}
        title={L("HTML 交互预览", "HTML Interactive Preview")}
        onFillComposer={onFillComposer}
        onSendPrompt={onSendPrompt}
        onToggleSource={() => setHtmlPreviewMode(false)}
      />
    );
  }

  const handleCopy = () => {
    void navigator.clipboard?.writeText(normalized);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };

  return (
    <CodeBlockSourceView
      lang={lang}
      isHtml={isHtml}
      isPreviewHint={isPreviewHint}
      disableHtmlPreview={disableHtmlPreview}
      streaming={streaming}
      copied={copied}
      isCollapsible={lineCount > COLLAPSE_LINE_THRESHOLD}
      expanded={expanded}
      lineCount={lineCount}
      highlighted={highlighted}
      onPreviewHtml={() => setHtmlPreviewMode(true)}
      onCopy={handleCopy}
      onToggleExpand={() => setExpanded((v) => !v)}
    />
  );
});
