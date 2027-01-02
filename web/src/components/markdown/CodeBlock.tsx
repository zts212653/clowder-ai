import type DOMPurifyNS from "dompurify";
import { Check, ChevronDown, ChevronUp, Code2, Copy, Download, Eye, Maximize2, WrapText } from "lucide-react";
import { Suspense, lazy, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ensureHighlightLanguage,
  highlightCodeSync,
  isHighlightLanguageLoaded,
  resolveHighlightLanguage,
} from "../../lib/codeHighlight";
import { useI18n } from "../../lib/i18n";
import { prepareSvgForCanvas } from "./svgNormalize";
import "./CodeBlock.css";

const LightboxShell = lazy(() =>
  import("./MediaLightbox").then((m) => ({ default: m.LightboxShell })),
);
const SvgInlineFrame = lazy(() =>
  import("./MediaLightbox").then((m) => ({ default: m.SvgInlineFrame })),
);
const SvgZoomLightbox = lazy(() =>
  import("./MediaLightbox").then((m) => ({ default: m.SvgZoomLightbox })),
);
const MermaidBlock = lazy(() =>
  import("./MermaidBlock").then((m) => ({ default: m.MermaidBlock })),
);
const HtmlVisualFrame = lazy(() =>
  import("./HtmlVisualFrame").then((m) => ({ default: m.HtmlVisualFrame })),
);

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

let domPurifyCache: typeof DOMPurifyNS | null = null;
let domPurifyPromise: Promise<typeof DOMPurifyNS> | null = null;

function loadDOMPurify(): Promise<typeof DOMPurifyNS> {
  if (domPurifyCache) return Promise.resolve(domPurifyCache);
  if (!domPurifyPromise) {
    domPurifyPromise = import("dompurify")
      .then((mod) => {
        domPurifyCache = mod.default;
        return domPurifyCache;
      })
      .catch((err) => {
        domPurifyPromise = null;
        throw err;
      });
  }
  return domPurifyPromise;
}

function useCopyFeedback(text: string) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);
  const onCopy = useCallback(() => {
    void navigator.clipboard?.writeText(text);
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, 1200);
  }, [text]);
  return { copied, onCopy };
}

function SvgBlock({ code, streaming }: { code: string; streaming?: boolean }) {
  const { L } = useI18n();
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const { copied, onCopy: handleCopy } = useCopyFeedback(code);
  const [zoomOpen, setZoomOpen] = useState(false);
  const [purify, setPurify] = useState<typeof DOMPurifyNS | null>(() => domPurifyCache);

  useEffect(() => {
    if (streaming || !code.trim() || purify) return;
    let active = true;
    void loadDOMPurify()
      .then((dp) => {
        if (active) setPurify(() => dp);
      })
      .catch(() => {
        // fallback stays in source view
      });
    return () => {
      active = false;
    };
  }, [code, streaming, purify]);

  const sanitizedSvg = useMemo(() => {
    if (streaming || !code.trim() || !purify) return "";
    return purify.sanitize(code, {
      USE_PROFILES: { svg: true, svgFilters: true },
      FORBID_TAGS: ["script", "foreignObject"],
    });
  }, [code, streaming, purify]);

  const inlineSvg = useMemo(() => prepareSvgForCanvas(sanitizedSvg), [sanitizedSvg]);
  const zoomSvg = useMemo(
    () => (zoomOpen && sanitizedSvg ? prepareSvgForCanvas(sanitizedSvg, { idSuffix: "-zoom" }) : null),
    [sanitizedSvg, zoomOpen],
  );

  const handleDownloadSvg = () => {
    void import("./MediaLightbox").then(({ downloadSvgFile }) => {
      downloadSvgFile(sanitizedSvg, "graphic.svg");
    });
  };

  const handleCanvasClick = () => {
    const sel = window.getSelection()?.toString();
    if (sel && sel.trim().length > 0) return;
    setZoomOpen(true);
  };

  const showPreview = !streaming && mode === "preview" && Boolean(sanitizedSvg);

  return (
    <div className="md-rich-block" data-code-lang="svg">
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
        <Suspense fallback={null}>
          <SvgInlineFrame
            className="md-svg-canvas"
            html={inlineSvg.html}
            width={inlineSvg.width}
            height={inlineSvg.height}
            onClick={handleCanvasClick}
          />
        </Suspense>
      ) : (
        <pre className="md-code-pre">
          <code>{code}</code>
        </pre>
      )}

      {zoomOpen && zoomSvg && (
        <Suspense fallback={null}>
          <SvgZoomLightbox
            title={L("SVG 预览", "SVG Preview")}
            svg={zoomSvg}
            onDownload={handleDownloadSvg}
            onClose={() => setZoomOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
}

function CodeBlockActions({
  extra,
  wrapped,
  copied,
  modal = false,
  onToggleWrap,
  onExpand,
  onCopy,
}: {
  extra?: ReactNode;
  wrapped: boolean;
  copied: boolean;
  modal?: boolean;
  onToggleWrap: () => void;
  onExpand?: () => void;
  onCopy: () => void;
}) {
  const { L } = useI18n();
  const wrapLabel = wrapped ? L("关闭自动换行", "Disable word wrap") : L("开启自动换行", "Enable word wrap");
  return (
    <>
      {extra}
      <button
        type="button"
        className={`md-head-btn${wrapped ? " is-active" : ""}`}
        onClick={onToggleWrap}
        title={wrapLabel}
        aria-label={wrapLabel}
        aria-pressed={wrapped}
      >
        <WrapText size={12} />
        {modal && <span>{L("换行", "Wrap")}</span>}
      </button>
      {onExpand && (
        <button
          type="button"
          className="md-head-btn"
          onClick={onExpand}
          title={L("放大查看代码", "Expand code")}
          aria-label={L("放大查看代码", "Expand code")}
        >
          <Maximize2 size={12} />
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
    </>
  );
}

function CodeBlockFrame({
  headerLabel,
  codeLang,
  modalTitle,
  lineCount,
  copyText,
  extraAction,
  renderInline,
  renderModal,
}: {
  headerLabel: string;
  codeLang?: string;
  modalTitle: string;
  lineCount: number;
  copyText: string;
  extraAction?: ReactNode;
  renderInline: (opts: { wrapped: boolean; expanded: boolean; isCollapsible: boolean }) => ReactNode;
  renderModal: () => ReactNode;
}) {
  const { L } = useI18n();
  const { copied, onCopy } = useCopyFeedback(copyText);
  const [wrapped, setWrapped] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [expanded, setExpanded] = useState(lineCount <= COLLAPSE_LINE_THRESHOLD);
  const isCollapsible = lineCount > COLLAPSE_LINE_THRESHOLD;
  const toggleWrap = () => setWrapped((v) => !v);

  return (
    <div className="md-code-block" data-code-lang={codeLang ?? ""}>
      <div className="md-block-head">
        <span className="md-block-lang">{headerLabel}</span>
        <div className="md-block-actions">
          <CodeBlockActions
            extra={extraAction}
            wrapped={wrapped}
            copied={copied}
            onToggleWrap={toggleWrap}
            onExpand={() => setModalOpen(true)}
            onCopy={onCopy}
          />
        </div>
      </div>
      {renderInline({ wrapped, expanded, isCollapsible })}
      {isCollapsible && (
        <button type="button" className="md-code-fold-btn" onClick={() => setExpanded((v) => !v)}>
          {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          <span>
            {expanded
              ? L("收起代码", "Collapse code")
              : L(`展开全部 ${lineCount} 行`, `Show all ${lineCount} lines`)}
          </span>
        </button>
      )}
      {modalOpen && (
        <Suspense fallback={null}>
          <LightboxShell
            size="table"
            onClose={() => setModalOpen(false)}
            title={
              <div className="md-file-modal-title">
                <Code2 size={14} className="md-table-modal-ico" />
                <span className="md-lightbox-title">{modalTitle}</span>
                {lineCount > 0 && (
                  <span className="md-file-modal-meta">
                    {L(`${lineCount} 行`, `${lineCount} ${lineCount === 1 ? "line" : "lines"}`)}
                  </span>
                )}
              </div>
            }
            controls={
              <CodeBlockActions
                wrapped={wrapped}
                copied={copied}
                modal
                onToggleWrap={toggleWrap}
                onCopy={onCopy}
              />
            }
          >
            <div className={`md-code-modal-stage md-root${wrapped ? " is-wrap" : ""}`}>{renderModal()}</div>
          </LightboxShell>
        </Suspense>
      )}
    </div>
  );
}

function renderDiffLines(lines: readonly string[]) {
  return lines.map((line, i) => {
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
  });
}

function DiffBlock({ code }: { code: string }) {
  const { L } = useI18n();
  const lines = useMemo(() => code.replace(/\n$/, "").split("\n"), [code]);
  return (
    <CodeBlockFrame
      headerLabel={L(
        `diff · ${lines.length} 行`,
        `diff · ${lines.length} ${lines.length === 1 ? "line" : "lines"}`,
      )}
      codeLang="diff"
      modalTitle="diff"
      lineCount={lines.length}
      copyText={code}
      renderInline={({ wrapped, expanded }) => (
        <div className={`md-diff-body${wrapped ? " is-wrap" : ""}`}>
          {renderDiffLines(expanded ? lines : lines.slice(0, COLLAPSE_LINE_THRESHOLD))}
        </div>
      )}
      renderModal={() => <div className="md-diff-body">{renderDiffLines(lines)}</div>}
    />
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

  const normalized = code.replace(/\n$/, "");
  const lineCount = useMemo(() => (normalized ? normalized.split("\n").length : 0), [normalized]);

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
  const canonicalLang = isSpecialBlock ? null : resolveHighlightLanguage(lang);
  const [highlightTick, setHighlightTick] = useState(0);
  useEffect(() => {
    if (!canonicalLang || isHighlightLanguageLoaded(canonicalLang)) return;
    let active = true;
    void ensureHighlightLanguage(canonicalLang).then((loaded) => {
      if (active && loaded) setHighlightTick((n) => n + 1);
    });
    return () => {
      active = false;
    };
  }, [canonicalLang]);

  const highlighted = useMemo(
    () => (isSpecialBlock ? "" : highlightCodeSync(normalized, canonicalLang ?? undefined)),
    [isSpecialBlock, normalized, canonicalLang, highlightTick],
  );

  if (lang === "mermaid") {
    return (
      <Suspense fallback={null}>
        <MermaidBlock code={normalized} streaming={streaming} />
      </Suspense>
    );
  }
  if (lang === "svg") return <SvgBlock code={normalized} streaming={streaming} />;
  if (lang === "diff" || lang === "patch") return <DiffBlock code={normalized} />;

  if (showHtmlPreview) {
    return (
      <Suspense fallback={null}>
        <HtmlVisualFrame
          html={normalized}
          topicId={topicId}
          title={L("HTML 交互预览", "HTML Interactive Preview")}
          onFillComposer={onFillComposer}
          onSendPrompt={onSendPrompt}
          onToggleSource={() => setHtmlPreviewMode(false)}
        />
      </Suspense>
    );
  }

  const codeNode = (
    <pre className="md-code-pre">
      <code
        className={lang ? `hljs language-${lang}` : "hljs"}
        dangerouslySetInnerHTML={{ __html: highlighted }}
      />
    </pre>
  );

  return (
    <CodeBlockFrame
      headerLabel={
        (lang || "text") +
        (!disableHtmlPreview && isHtml && isPreviewHint && streaming
          ? L(" · 生成交互视图中…", " · Generating preview…")
          : "")
      }
      codeLang={lang}
      modalTitle={lang || "text"}
      lineCount={lineCount}
      copyText={normalized}
      extraAction={
        !disableHtmlPreview && isHtml && !streaming ? (
          <button
            type="button"
            className="md-head-btn"
            onClick={() => setHtmlPreviewMode(true)}
            title={L("在沙箱中交互预览", "Interactive sandbox preview")}
          >
            <Eye size={12} />
            <span>{L("预览", "Preview")}</span>
          </button>
        ) : undefined
      }
      renderInline={({ wrapped, expanded, isCollapsible }) => (
        <div className={`md-code-scroll${wrapped ? " is-wrap" : ""}${isCollapsible && !expanded ? " is-collapsed" : ""}`}>
          {codeNode}
        </div>
      )}
      renderModal={() => codeNode}
    />
  );
});
