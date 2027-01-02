import "./HtmlVisualFrame.css";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Maximize2,
  PanelRightOpen,
  RotateCw,
} from "lucide-react";
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { topicFileRawUrl, topicVisualUrl } from "../../lib/api";
import { getFonts, subscribeFonts } from "../../lib/fontPrefs";
import { tr, useI18n } from "../../lib/i18n";
import { openHtmlBlobInNewTab } from "../../lib/openRouter";
import { relayClient } from "../../lib/relayClient";
import type { PreviewTab } from "../../lib/workbenchTabs";
import { observeHtmlThumbVisibility } from "../../lib/workThumbScale";
import { SaveWorkButton } from "../../ui/SaveWork";
import { parseVisualResourceNotice, type VisualResourceNotice } from "./htmlVisualFallback";
import {
  buildSandboxedSrcDoc,
  getResolvedTheme,
  HtmlVisualPendingSendBar,
  HtmlVisualSourceToggleBtn,
  INLINE_HEIGHT_LIMIT,
  postThemeCssToIframe,
  VisualResourceNoticeBar,
} from "./htmlVisualParts";
import { rewriteLocalAssetUrls } from "./htmlVisualRewrite";
import { LightboxShell } from "./MediaLightbox";
import { OpenVisualContext } from "./openVisualContext";

export { OpenVisualContext };

interface HtmlVisualFrameProps {
  embedded?: boolean;
  /** Inline HTML source (from ```html preview or toggled ```html block). */
  html?: string;
  /** File name in topic scratch visual dir (from ::clowder-visual / ::orca-visual). */
  file?: string;
  topicId?: string;
  title?: string;
  streaming?: boolean;
  onFillComposer?: (text: string) => void;
  onSendPrompt?: (text: string) => void;
  /** Optional callback when user wants to switch back to code block mode. */
  onToggleSource?: () => void;
}

function useHtmlVisualBridge({
  frameId,
  iframeRef,
  modalIframeRef,
  onFillComposer,
  onSendPrompt,
}: {
  frameId: string;
  iframeRef: React.RefObject<HTMLIFrameElement | null>;
  modalIframeRef: React.RefObject<HTMLIFrameElement | null>;
  onFillComposer?: (text: string) => void;
  onSendPrompt?: (text: string) => void;
}) {
  const [theme, setTheme] = useState<"dark" | "light">(getResolvedTheme);
  const [height, setHeight] = useState<number>(64);
  const [bridgeFeedback, setBridgeFeedback] = useState<string | null>(null);
  const [pendingSendText, setPendingSendText] = useState<string | null>(null);
  const [resourceNotice, setResourceNotice] = useState<VisualResourceNotice | null>(null);

  useEffect(() => {
    const pushTheme = (next: "dark" | "light") => {
      postThemeCssToIframe(iframeRef.current, next);
      postThemeCssToIframe(modalIframeRef.current, next);
    };
    const observer = new MutationObserver(() => {
      const next = getResolvedTheme();
      setTheme(next);
      pushTheme(next);
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    let lastBody = getFonts().bodyFamily;
    let lastCode = getFonts().codeFamily;
    const unsubFonts = subscribeFonts(() => {
      const f = getFonts();
      if (f.bodyFamily === lastBody && f.codeFamily === lastCode) return;
      lastBody = f.bodyFamily;
      lastCode = f.codeFamily;
      pushTheme(getResolvedTheme());
    });
    return () => {
      observer.disconnect();
      unsubFonts();
    };
  }, [iframeRef, modalIframeRef]);

  useEffect(() => {
    const flashFilled = () => {
      const filledMsg = tr("已填入输入框", "Inserted into composer");
      setBridgeFeedback(filledMsg);
      window.setTimeout(
        () => setBridgeFeedback((curr) => (curr === filledMsg ? null : curr)),
        1800,
      );
    };
    const onMessage = (ev: MessageEvent) => {
      const d = ev.data as {
        __clowderVisual?: boolean;
        id?: string;
        type?: string;
        height?: number;
        text?: string;
      } | null;
      if (!d || !d.__clowderVisual || d.id !== frameId) return;
      const fromInline = ev.source === iframeRef.current?.contentWindow;
      const fromModal = ev.source === modalIframeRef.current?.contentWindow;
      if (!fromInline && !fromModal) return;

      if (d.type === "resource") {
        const notice = parseVisualResourceNotice(d, frameId);
        if (notice) setResourceNotice(notice);
        return;
      }
      if (d.type === "resize" && fromInline && typeof d.height === "number" && Number.isFinite(d.height)) {
        setHeight(Math.max(36, Math.ceil(d.height)));
      } else if (d.type === "fill" && typeof d.text === "string" && d.text.trim()) {
        onFillComposer?.(d.text.trim());
        flashFilled();
      } else if (d.type === "send" && typeof d.text === "string" && d.text.trim()) {
        const clean = d.text.trim();
        onFillComposer?.(clean);
        if (onSendPrompt) setPendingSendText(clean);
        else flashFilled();
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [frameId, iframeRef, modalIframeRef, onFillComposer, onSendPrompt]);

  return {
    theme, height, bridgeFeedback, pendingSendText, setPendingSendText,
    resourceNotice, setResourceNotice,
  };
}

function useHtmlVisualSource({
  html,
  file,
  topicId,
  streaming,
  reloadTick,
  onResetBeforeLoad,
}: {
  html?: string;
  file?: string;
  topicId?: string;
  streaming: boolean;
  reloadTick: number;
  onResetBeforeLoad: () => void;
}) {
  const [loadedHtml, setLoadedHtml] = useState<string>(html ?? "");
  const [loading, setLoading] = useState<boolean>(Boolean(file && !html));
  const [error, setError] = useState<string | null>(null);
  const resetRef = useRef(onResetBeforeLoad);
  resetRef.current = onResetBeforeLoad;

  const fetchVisual = useCallback(async () => {
    if (!file || !topicId) return;
    setLoading(true);
    setError(null);
    try {
      const url = topicVisualUrl(topicId, file);
      const res = relayClient.isRemoteMode()
        ? await relayClient.request(url, { method: "GET" })
        : await fetch(url);
      if (!res.ok) {
        let msg = `${res.status}`;
        try {
          const data = JSON.parse(await res.text()) as { error?: string };
          if (data.error) msg = data.error;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }
      setLoadedHtml(await res.text());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [file, topicId]);

  useEffect(() => {
    resetRef.current();
    if (html !== undefined) {
      setLoadedHtml(html);
      setLoading(false);
      setError(null);
      return;
    }
    if (file && topicId && !streaming) void fetchVisual();
  }, [html, file, topicId, streaming, fetchVisual, reloadTick]);

  return { loadedHtml, loading, error };
}

interface HtmlVisualToolbarProps {
  embedded?: boolean;
  floating?: boolean;
  displayTitle: string;
  bridgeFeedback: string | null;
  loading: boolean;
  error: string | null;
  showSource: boolean;
  height: number;
  expanded: boolean;
  streaming: boolean;
  srcDoc: string;
  file?: string;
  frameId: string;
  topicId?: string;
  title?: string;
  loadedHtml: string;
  copied: boolean;
  openVisual: ((tab: Extract<PreviewTab, { kind: "visual" }>) => void) | null;
  onToggleExpand: () => void;
  onToggleSource?: () => void;
  onSwitchToHostSource: () => void;
  onToggleInlineSource: () => void;
  onReload: () => void;
  onOpenFullscreen: () => void;
  onCopy: () => void;
}

function HtmlVisualToolbar(props: HtmlVisualToolbarProps) {
  const { L } = useI18n();
  const {
    embedded, floating, displayTitle, bridgeFeedback, loading, error, showSource, height,
    expanded, streaming, srcDoc, file, frameId, topicId, title, loadedHtml, copied,
    openVisual, onToggleExpand, onToggleSource, onSwitchToHostSource,
    onToggleInlineSource, onReload, onOpenFullscreen, onCopy,
  } = props;

  return (
    <div
      className={
        floating
          ? `md-visual-float-bar${bridgeFeedback ? " is-visible" : ""}`
          : "md-block-head md-visual-head"
      }
    >
      {(!floating || bridgeFeedback) && (
        <div className="md-visual-title-group">
          {!embedded && !floating && <span className="md-block-lang">{displayTitle}</span>}
          {bridgeFeedback && <span className="md-bridge-pill">{bridgeFeedback}</span>}
        </div>
      )}
      <div className="md-block-actions">
        {!embedded && !floating && !loading && !error && !showSource && height > INLINE_HEIGHT_LIMIT && (
          <button
            type="button"
            className="md-head-btn"
            onClick={onToggleExpand}
            aria-expanded={expanded}
            aria-label={expanded ? L("收起", "Collapse") : L("展开完整高度", "Expand full height")}
            title={expanded ? L("收起", "Collapse") : L("展开完整高度", "Expand full height")}
          >
            {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            <span>{expanded ? L("收起", "Collapse") : L("展开", "Expand")}</span>
          </button>
        )}
        {openVisual && !embedded && !streaming && !loading && !error && srcDoc && (
          <button
            type="button"
            className="md-head-btn"
            title={L("在右侧分屏预览", "Preview in right panel")}
            aria-label={L("在右侧分屏预览", "Preview in right panel")}
            onClick={() =>
              openVisual({
                id: `visual:${file || frameId}`,
                kind: "visual",
                title: displayTitle,
                ...(file ? { file } : { html: loadedHtml }),
              })
            }
          >
            <PanelRightOpen size={13} />
          </button>
        )}
        <HtmlVisualSourceToggleBtn
          hasHostToggle={Boolean(onToggleSource)}
          showSource={showSource}
          compact={Boolean(floating)}
          onSwitchToHostSource={onSwitchToHostSource}
          onToggleInlineSource={onToggleInlineSource}
        />
        <button type="button" className="md-head-btn" onClick={onReload} title={L("重新加载", "Reload")}>
          <RotateCw size={12} />
        </button>
        <button type="button" className="md-head-btn" onClick={onOpenFullscreen} title={L("全屏查看", "Fullscreen")}>
          <Maximize2 size={12} />
        </button>
        {!streaming && !loading && !error && loadedHtml.trim() && (
          <SaveWorkButton
            iconSize={12}
            className="md-head-btn"
            source={{ html: loadedHtml, title, name: file || title || L("交互预览", "Interactive preview") }}
          />
        )}
        {file && topicId && (
          <a
            className="md-head-btn"
            href={topicVisualUrl(topicId, file)}
            target="_blank"
            rel="noopener noreferrer"
            title={L("在新标签页打开", "Open in new tab")}
            onClick={(e) => {
              if (!relayClient.isRemoteMode() || !loadedHtml.trim()) return;
              e.preventDefault();
              openHtmlBlobInNewTab(loadedHtml);
            }}
          >
            <ExternalLink size={12} />
          </a>
        )}
        <button
          type="button"
          className={`md-head-btn${copied ? " is-copied" : ""}`}
          onClick={onCopy}
          title={copied ? L("已复制源码", "Source copied") : L("复制源码", "Copy source")}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
        </button>
      </div>
    </div>
  );
}

interface HtmlVisualFullscreenModalProps {
  displayTitle: string;
  frameId: string;
  reloadTick: number;
  modalIframeRef: React.RefObject<HTMLIFrameElement | null>;
  srcDoc: string;
  loadedHtml: string;
  showSource: boolean;
  resourceNotice: VisualResourceNotice | null;
  streaming: boolean;
  loading: boolean;
  error: string | null;
  file?: string;
  topicId?: string;
  title?: string;
  onToggleSource?: () => void;
  onReload: () => void;
  onSwitchToHostSource: () => void;
  onToggleInlineSource: () => void;
  onOpenSourceView: () => void;
  onClose: () => void;
}

function HtmlVisualFullscreenModal(props: HtmlVisualFullscreenModalProps) {
  const { L } = useI18n();
  const {
    displayTitle, frameId, reloadTick, modalIframeRef, srcDoc, loadedHtml,
    showSource, resourceNotice, streaming, loading, error, file, topicId, title,
    onToggleSource, onReload, onSwitchToHostSource, onToggleInlineSource,
    onOpenSourceView, onClose,
  } = props;

  return (
    <LightboxShell
      title={displayTitle}
      size="wide"
      onClose={onClose}
      controls={
        <>
          <button type="button" className="md-head-btn" onClick={onReload} title={L("重新加载", "Reload")}>
            <RotateCw size={12} />
          </button>
          <HtmlVisualSourceToggleBtn
            hasHostToggle={Boolean(onToggleSource)}
            showSource={showSource}
            onSwitchToHostSource={onSwitchToHostSource}
            onToggleInlineSource={onToggleInlineSource}
          />
          {!streaming && !loading && !error && loadedHtml.trim() && (
            <SaveWorkButton
              label
              iconSize={12}
              className="md-head-btn"
              source={{
                html: loadedHtml,
                title,
                name: file || title || L("交互预览", "Interactive preview"),
              }}
            />
          )}
          {file && topicId && (
            <a
              className="md-head-btn"
              href={topicVisualUrl(topicId, file)}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => {
                if (!relayClient.isRemoteMode() || !loadedHtml.trim()) return;
                e.preventDefault();
                openHtmlBlobInNewTab(loadedHtml);
              }}
            >
              <ExternalLink size={12} />
              <span>{L("新标签页", "New tab")}</span>
            </a>
          )}
        </>
      }
    >
      {resourceNotice && !showSource && (
        <VisualResourceNoticeBar notice={resourceNotice} onViewSource={onOpenSourceView} />
      )}
      {showSource ? (
        <div className="md-visual-fullsource">
          <pre className="md-code-pre">
            <code>{loadedHtml}</code>
          </pre>
        </div>
      ) : (
        <div className="md-lightbox-iframe-wrap">
          <iframe
            key={`${frameId}-modal-${reloadTick}`}
            ref={modalIframeRef}
            className="md-visual-iframe-full"
            sandbox="allow-scripts allow-downloads"
            allowFullScreen
            allow="fullscreen *"
            srcDoc={srcDoc}
            title={displayTitle}
            onLoad={(e) => postThemeCssToIframe(e.currentTarget)}
          />
        </div>
      )}
    </LightboxShell>
  );
}

function HtmlVisualStageContent({
  loading,
  error,
  file,
  showSource,
  loadedHtml,
  frameId,
  reloadTick,
  iframeRef,
  srcDoc,
  displayTitle,
  embedded,
  frameless,
  inViewport,
  height,
  expanded,
  onToggleExpand,
}: {
  loading: boolean;
  error: string | null;
  file?: string;
  showSource: boolean;
  loadedHtml: string;
  frameId: string;
  reloadTick: number;
  iframeRef: React.RefObject<HTMLIFrameElement | null>;
  srcDoc: string;
  displayTitle: string;
  embedded?: boolean;
  frameless?: boolean;
  inViewport: boolean;
  height: number;
  expanded: boolean;
  onToggleExpand?: () => void;
}) {
  const { L } = useI18n();
  if (loading) {
    return <div className="md-visual-state">{L("正在加载交互视图…", "Loading interactive view…")}</div>;
  }
  if (error) {
    return (
      <div className="md-visual-state is-error">
        {L(`无法加载交互视图（${file}）：${error}`, `Failed to load interactive view (${file}): ${error}`)}
      </div>
    );
  }
  if (showSource) {
    return (
      <pre className="md-code-pre">
        <code>{loadedHtml}</code>
      </pre>
    );
  }
  const stageHeight = embedded ? "100%" : Math.min(height, expanded ? 2400 : INLINE_HEIGHT_LIMIT);
  const canExpand = Boolean(frameless && !embedded && height > INLINE_HEIGHT_LIMIT && onToggleExpand);
  return (
    <div className={`md-visual-stage${canExpand && !expanded ? " is-clamped" : ""}`}>
      {embedded || inViewport ? (
        <iframe
          key={`${frameId}-${reloadTick}`}
          ref={iframeRef}
          className="md-visual-iframe"
          sandbox="allow-scripts"
          srcDoc={srcDoc}
          title={displayTitle}
          onLoad={(e) => postThemeCssToIframe(e.currentTarget)}
          style={{ height: stageHeight }}
        />
      ) : (
        <div className="md-visual-offscreen" style={{ height: stageHeight }} aria-hidden="true" />
      )}
      {canExpand && (
        <div className={`md-visual-expand-bar${expanded ? " is-expanded" : ""}`}>
          <button
            type="button"
            className="md-visual-expand-btn"
            onClick={onToggleExpand}
            aria-expanded={expanded}
          >
            {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            <span>{expanded ? L("收起", "Collapse") : L("展开全部", "Show more")}</span>
          </button>
        </div>
      )}
    </div>
  );
}

function useHtmlVisualController({
  html,
  file,
  topicId,
  title,
  streaming,
  onFillComposer,
  onSendPrompt,
  onToggleSource,
}: Pick<
  HtmlVisualFrameProps,
  "html" | "file" | "topicId" | "title" | "onFillComposer" | "onSendPrompt" | "onToggleSource"
> & { streaming: boolean }) {
  const { L } = useI18n();
  const frameId = useId();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const modalIframeRef = useRef<HTMLIFrameElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [copied, setCopied] = useState(false);

  const bridge = useHtmlVisualBridge({
    frameId, iframeRef, modalIframeRef, onFillComposer, onSendPrompt,
  });
  const { loadedHtml, loading, error } = useHtmlVisualSource({
    html, file, topicId, streaming, reloadTick,
    onResetBeforeLoad: () => {
      bridge.setResourceNotice(null);
      setExpanded(false);
    },
  });

  const srcDoc = useMemo(() => {
    if (!loadedHtml.trim()) return "";
    const rewritten = file
      ? rewriteLocalAssetUrls(loadedHtml, topicId, undefined, {
          visualUrl: topicVisualUrl,
          fileRawUrl: topicFileRawUrl,
        })
      : loadedHtml;
    return buildSandboxedSrcDoc(rewritten, frameId, bridge.theme);
  }, [loadedHtml, file, topicId, frameId, bridge.theme]);

  const displayTitle = title || file || L("交互式 HTML", "Interactive HTML");
  const handleCopy = () => {
    void navigator.clipboard?.writeText(loadedHtml);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };
  const handleReload = () => { bridge.setResourceNotice(null); setReloadTick((n) => n + 1); };
  const toggleSourceView = () => { bridge.setResourceNotice(null); setShowSource((v) => !v); };
  const handleSwitchToHostSource = () => {
    bridge.setResourceNotice(null);
    setFullscreen(false);
    onToggleSource?.();
  };
  const openSourceView = () => {
    bridge.setResourceNotice(null);
    if (onToggleSource) { setFullscreen(false); onToggleSource(); return; }
    setShowSource(true);
  };

  return {
    frameId, iframeRef, modalIframeRef, expanded, setExpanded, showSource, fullscreen,
    setFullscreen, reloadTick, copied, bridge, loadedHtml, loading, error, srcDoc, displayTitle,
    handleCopy, handleReload, toggleSourceView, handleSwitchToHostSource, openSourceView,
  };
}

export function HtmlVisualFrame({
  embedded,
  html,
  file,
  topicId,
  title,
  streaming = false,
  onFillComposer,
  onSendPrompt,
  onToggleSource,
}: HtmlVisualFrameProps) {
  const openVisual = useContext(OpenVisualContext);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [inViewport, setInViewport] = useState(Boolean(embedded));
  const c = useHtmlVisualController({
    html, file, topicId, title, streaming, onFillComposer, onSendPrompt, onToggleSource,
  });

  useEffect(() => {
    if (embedded) {
      setInViewport(true);
      return;
    }
    const el = wrapRef.current;
    if (!el) return;
    return observeHtmlThumbVisibility(el, setInViewport, "360px");
  }, [embedded]);

  const isFrameless = !embedded && !c.showSource && !c.loading && !c.error;

  return (
    <div
      ref={wrapRef}
      className={`md-visual-wrap${embedded ? " is-embedded" : ""}${isFrameless ? " is-frameless" : ""}`}
    >
      <HtmlVisualToolbar
        embedded={embedded} floating={isFrameless} displayTitle={c.displayTitle} bridgeFeedback={c.bridge.bridgeFeedback}
        loading={c.loading} error={c.error} showSource={c.showSource} height={c.bridge.height}
        expanded={c.expanded} streaming={streaming} srcDoc={c.srcDoc} file={file} frameId={c.frameId}
        topicId={topicId} title={title} loadedHtml={c.loadedHtml} copied={c.copied} openVisual={openVisual}
        onToggleExpand={() => c.setExpanded((v) => !v)} onToggleSource={onToggleSource}
        onSwitchToHostSource={c.handleSwitchToHostSource} onToggleInlineSource={c.toggleSourceView}
        onReload={c.handleReload} onOpenFullscreen={() => c.setFullscreen(true)} onCopy={c.handleCopy}
      />

      {c.bridge.pendingSendText && onSendPrompt && (
        <HtmlVisualPendingSendBar
          pendingSendText={c.bridge.pendingSendText}
          onSendNow={() => {
            const toSend = c.bridge.pendingSendText!;
            c.bridge.setPendingSendText(null);
            onSendPrompt(toSend);
          }}
          onKeepDraft={() => c.bridge.setPendingSendText(null)}
        />
      )}

      {c.bridge.resourceNotice && !c.showSource && !c.loading && !c.error && (
        <VisualResourceNoticeBar notice={c.bridge.resourceNotice} onViewSource={c.openSourceView} />
      )}

      <HtmlVisualStageContent
        loading={c.loading} error={c.error} file={file} showSource={c.showSource}
        loadedHtml={c.loadedHtml} frameId={c.frameId} reloadTick={c.reloadTick}
        iframeRef={c.iframeRef} srcDoc={c.srcDoc} displayTitle={c.displayTitle}
        embedded={embedded} frameless={isFrameless} inViewport={inViewport} height={c.bridge.height} expanded={c.expanded}
        onToggleExpand={() => c.setExpanded((v) => !v)}
      />

      {c.fullscreen && !c.error && (
        <HtmlVisualFullscreenModal
          displayTitle={c.displayTitle} frameId={c.frameId} reloadTick={c.reloadTick}
          modalIframeRef={c.modalIframeRef} srcDoc={c.srcDoc} loadedHtml={c.loadedHtml}
          showSource={c.showSource} resourceNotice={c.bridge.resourceNotice} streaming={streaming}
          loading={c.loading} error={c.error} file={file} topicId={topicId} title={title}
          onToggleSource={onToggleSource} onReload={c.handleReload}
          onSwitchToHostSource={c.handleSwitchToHostSource} onToggleInlineSource={c.toggleSourceView}
          onOpenSourceView={c.openSourceView} onClose={() => c.setFullscreen(false)}
        />
      )}
    </div>
  );
}
