import { Music } from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  ensureHighlightLanguage,
  highlightLineSync,
  isHighlightLanguageLoaded,
  resolveHighlightLanguage,
} from "../lib/codeHighlight";
import { useWindowFullscreenShell } from "../ui/useWindowFullscreen";
import { ApiError, api, groupsApi, parseGroupFileAttachmentUrl, type Agent, type TopicFilePreview } from "../lib/api";
import { parentDirOfPath, parseLocalFileRef } from "../lib/fileRef";
import { useI18n } from "../lib/i18n";
import {
  formatCodeSelectionFileRef,
  resolveCodeLineRange,
  type QuoteSource,
} from "../lib/selectionQuote";
import type { DocumentTab } from "../lib/workbenchTabs";
import { DiffTabContent } from "./CenterDiffTabContent";
import {
  FileTabBinaryView,
  FileTabCodeView,
  FileTabDirectoryView,
  FileTabErrorView,
  FileTabToolbar,
  formatBytes,
  type FileCenterTab,
  type FileTabErrorInfo,
} from "./CenterFileTabParts";
import { useFileActions } from "../ui/FileContextMenu";
import { MarkdownContent } from "./markdown/MarkdownContent";

const ImageLightbox = lazy(() =>
  import("./markdown/FilePreviewModal").then((m) => ({ default: m.ImageLightbox })),
);
import { VideoPreviewPlayer } from "./VideoPreviewPlayer";
import { relayClient } from "../lib/relayClient";
import { REMOTE_TUNNEL_MAX_VIDEO_BYTES } from "../lib/fileRef";
import { PluginViewFrame, useContentProvider } from "../ui/PluginViewFrame";
import { RelayImage, useRelayMediaUrl } from "../ui/RelayImage";
import { SelectionQuotePopover } from "../ui/SelectionQuotePopover";
import { ViewerFindBar, ViewerFindButton, useViewerFind } from "../ui/ViewerFindBar";
import "./CenterViewerFallback.css";
import "./CenterTabViewer.css";

export { makeDiffCenterTab, makeFileCenterTab, makeWorkCenterTab, type CenterTab } from "../lib/workbenchTabs";

function isMarkdownFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".markdown") || lower.endsWith(".mdx");
}

function readInitialWrap(): boolean {
  try {
    const saved = localStorage.getItem("clowder-viewer-wrap");
    return saved === null ? true : saved === "1";
  } catch {
    return true;
  }
}

interface CenterTabViewerProps {
  topicId: string;
  tab: DocumentTab;
  agents: Agent[];
  onOpenFile: (fileRef: string) => void;
  onQuoteFile: (refText: string) => void;
  onQuoteSelection?: (quoteBlock: string) => void;
  onOpenWork?: (workId: string, version?: number) => void;
}

export function CenterTabViewer({
  topicId,
  tab,
  agents,
  onOpenFile,
  onQuoteFile,
  onQuoteSelection,
  onOpenWork,
}: CenterTabViewerProps) {
  const [softWrap, setSoftWrap] = useState<boolean>(readInitialWrap);

  const toggleWrap = () => {
    setSoftWrap((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("clowder-viewer-wrap", next ? "1" : "0");
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  if (tab.kind === "diff") {
    return (
      <DiffTabContent
        topicId={topicId}
        tab={tab}
        softWrap={softWrap}
        onToggleWrap={toggleWrap}
        onOpenFile={onOpenFile}
        onQuoteFile={onQuoteFile}
      />
    );
  }

  return (
    <FileTabContent
      topicId={topicId}
      tab={tab}
      agents={agents}
      softWrap={softWrap}
      onToggleWrap={toggleWrap}
      onOpenFile={onOpenFile}
      onQuoteFile={onQuoteFile}
      onQuoteSelection={onQuoteSelection}
      onOpenWork={onOpenWork}
    />
  );
}

function useFileTabData(topicId: string, fileRef: string) {
  const [data, setData] = useState<TopicFilePreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorInfo, setErrorInfo] = useState<FileTabErrorInfo | null>(null);
  const [richMode, setRichMode] = useState<"render" | "source">("render");
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [selRange, setSelRange] = useState<{ start: number; end: number } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setErrorInfo(null);
    setData(null);
    setSelRange(null);
    setLightboxOpen(false);

    const groupFile = parseGroupFileAttachmentUrl(fileRef);
    const req = groupFile
      ? groupsApi.previewGroupFile(groupFile.groupId, groupFile.fileId)
      : api.getTopicFile(topicId, fileRef);
    void req
      .then((res) => {
        if (cancelled) return;
        setData(res);
        if (res.focusStart && res.focusStart > 0) {
          const fs = res.focusStart;
          const fe = res.focusEnd && res.focusEnd >= fs ? res.focusEnd : fs;
          setSelRange({ start: fs, end: fe });
          setRichMode("source");
        } else {
          setSelRange(null);
          setRichMode("render");
        }
      })
      .catch((e) => {
        if (cancelled) return;
        if (e instanceof ApiError) {
          setErrorInfo({ message: e.message, code: e.code, path: e.path });
        } else {
          setErrorInfo({ message: e instanceof Error ? e.message : String(e) });
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [topicId, fileRef]);

  return {
    data,
    loading,
    errorInfo,
    richMode,
    setRichMode,
    lightboxOpen,
    setLightboxOpen,
    selRange,
    setSelRange,
  };
}

interface FileTabPreviewBodyProps {
  topicId: string;
  tab: FileCenterTab;
  data: TopicFilePreview | null;
  loading: boolean;
  errorInfo: FileTabErrorInfo | null;
  previewKind: string;
  provider: ReturnType<typeof useContentProvider>;
  parsedDisplayPath: string;
  actionPath: string;
  downloadHref?: string;
  showRenderedHtml: boolean;
  showRenderedMd: boolean;
  lines: string[];
  startLine: number;
  selStart: number;
  selEnd: number;
  softWrap: boolean;
  focusRowRef: RefObject<HTMLDivElement | null>;
  onOpenFile: (fileRef: string) => void;
  onOpenWork?: (workId: string, version?: number) => void;
  onOpenLightbox: () => void;
  onLineClick: (lineNo: number, shiftKey: boolean) => void;
}

function FileTabMediaBody({
  previewKind,
  data,
  actionPath,
  downloadHref,
  onOpenLightbox,
}: {
  previewKind: string;
  data: TopicFilePreview;
  actionPath: string;
  downloadHref?: string;
  onOpenLightbox: () => void;
}) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  const [videoRetry, setVideoRetry] = useState(0);
  const isVideo = previewKind === "video" && Boolean(data.rawUrl);
  const isTunneledStream =
    Boolean(data.rawUrl) && (previewKind === "video" || previewKind === "pdf" || previewKind === "audio");
  const remoteBlocked = Boolean(
    isVideo && relayClient.isRelayOnlyMode() && data.size > REMOTE_TUNNEL_MAX_VIDEO_BYTES,
  );
  const { resolvedUrl: resolvedMediaUrl } = useRelayMediaUrl(
    isTunneledStream && !remoteBlocked ? data.rawUrl : null,
    undefined,
    videoRetry,
  );
  if (previewKind === "image" && data.rawUrl) {
    return (
      <div className="center-viewer-img-wrap">
        <RelayImage
          src={data.rawUrl}
          alt={data.name}
          title={L("放大查看（右键更多操作）", "Zoom in (right-click for more)")}
          className="center-viewer-img"
          onClick={onOpenLightbox}
          onContextMenu={(e) => {
            fileActions?.openContextMenu(e, {
              fileRef: actionPath,
              label: data.name,
              imageSrc: data.rawUrl,
              downloadUrl: downloadHref,
              hideOpenInTab: true,
              onOpenLightbox,
            });
          }}
        />
      </div>
    );
  }
  if (previewKind === "pdf" && data.rawUrl) {
    return resolvedMediaUrl
      ? <iframe src={resolvedMediaUrl} title={data.name} className="center-viewer-embed" />
      : <div className="md-file-modal-state">{L("正在读取文件…", "Loading file…")}</div>;
  }
  if (previewKind === "video" && data.rawUrl) {
    return (
      <div className="center-viewer-media-wrap">
        <VideoPreviewPlayer
          src={resolvedMediaUrl || ""}
          title={data.name}
          sizeBytes={data.size}
          downloadHref={remoteBlocked ? undefined : downloadHref}
          remoteBlocked={remoteBlocked}
          variant="viewer"
          onRetry={() => setVideoRetry((n) => n + 1)}
          onOpenInDefaultApp={
            fileActions && !relayClient.isRemoteMode()
              ? () => void fileActions.openInDefaultApp(actionPath)
              : undefined
          }
          onCopyPath={() => void navigator.clipboard?.writeText(actionPath)}
        />
      </div>
    );
  }
  return (
    <div className="center-viewer-fallback">
      <Music size={28} className="center-viewer-fallback-ico" />
      <div className="center-viewer-fallback-title">{data.name}</div>
      <div className="center-viewer-fallback-sub">{formatBytes(data.size)}</div>
      <audio controls src={resolvedMediaUrl || ""} className="center-viewer-audio" />
    </div>
  );
}

function FileTabPreviewBody(props: FileTabPreviewBodyProps) {
  const { L } = useI18n();
  const { topicId, tab, data, loading, errorInfo, previewKind, provider, parsedDisplayPath, actionPath, downloadHref, showRenderedHtml, showRenderedMd } = props;

  if (loading) {
    return <div className="md-file-modal-state">{L("正在读取文件…", "Loading file…")}</div>;
  }
  if (errorInfo) {
    return <FileTabErrorView errorInfo={errorInfo} fallbackPath={parsedDisplayPath} actionPath={actionPath} />;
  }
  if (provider && downloadHref) {
    return (
      <PluginViewFrame
        mode="content_provider"
        pluginId={provider.pluginId}
        entry={provider.entry}
        title={provider.title}
        source={{ url: downloadHref, name: data?.name || tab.title, size: data?.size }}
        className="center-viewer-embed"
        onOpenWork={props.onOpenWork}
      />
    );
  }
  if (data?.rawUrl && (previewKind === "image" || previewKind === "pdf" || previewKind === "video" || previewKind === "audio")) {
    return (
      <FileTabMediaBody
        previewKind={previewKind}
        data={data}
        actionPath={actionPath}
        downloadHref={downloadHref}
        onOpenLightbox={props.onOpenLightbox}
      />
    );
  }
  if (previewKind === "dir" && data) {
    return <FileTabDirectoryView data={data} onOpenFile={props.onOpenFile} />;
  }
  if (showRenderedHtml && (data?.sandboxUrl || typeof data?.content === "string")) {
    return (
      <iframe
        src={data?.sandboxUrl || undefined}
        srcDoc={data?.sandboxUrl ? undefined : data?.content}
        title={data.name}
        sandbox="allow-scripts allow-downloads"
        allowFullScreen
        allow="fullscreen *"
        className="center-viewer-embed"
      />
    );
  }
  if (data?.isBinary) {
    return <FileTabBinaryView data={data} tabTitle={tab.title} actionPath={actionPath} downloadHref={downloadHref} />;
  }
  if (showRenderedMd) {
    return (
      <div className="center-viewer-doc">
        <MarkdownContent
          content={data?.content ?? ""}
          topicId={topicId}
          basePath={data?.path ? parentDirOfPath(data.path) : undefined}
          disableMentions
          onOpenFile={props.onOpenFile}
        />
        {data?.truncated && (
          <div className="md-file-truncated">
            {L(
              `已截取第 ${data.startLine}–${data.endLine} 行（共 ${data.totalLines} 行）`,
              `Showing lines ${data.startLine}–${data.endLine} of ${data.totalLines}`,
            )}
          </div>
        )}
      </div>
    );
  }
  return (
    <FileTabCodeView
      lines={props.lines}
      startLine={props.startLine}
      selStart={props.selStart}
      selEnd={props.selEnd}
      focusStart={data?.focusStart ?? 0}
      softWrap={props.softWrap}
      focusRowRef={props.focusRowRef}
      data={data}
      onLineClick={props.onLineClick}
    />
  );
}

interface FileTabContentProps {
  topicId: string;
  tab: FileCenterTab;
  agents: Agent[];
  softWrap: boolean;
  onToggleWrap: () => void;
  onOpenFile: (fileRef: string) => void;
  onQuoteFile: (refText: string) => void;
  onQuoteSelection?: (quoteBlock: string) => void;
  onOpenWork?: (workId: string, version?: number) => void;
}

function resolveFileTabModes(
  data: TopicFilePreview | null,
  tabTitle: string,
  richMode: "render" | "source",
) {
  const previewKind =
    data?.previewKind ?? (data?.isDir ? "dir" : data?.isImage ? "image" : data?.isBinary ? "binary" : "text");
  const isMd = Boolean(
    data &&
      previewKind === "text" &&
      !data.isImage &&
      !data.isBinary &&
      !data.isDir &&
      isMarkdownFileName(data.name || tabTitle),
  );
  const isHtmlPreviewable = Boolean(
    data &&
      !data.isImage &&
      !data.isBinary &&
      !data.isDir &&
      ((previewKind === "html" && data.sandboxUrl) ||
        (relayClient.isRemoteMode() &&
          (previewKind === "html" || /\.html?$/i.test(data.name || tabTitle)) &&
          typeof data.content === "string")),
  );
  const showRenderedMd = isMd && richMode === "render";
  const showRenderedHtml = isHtmlPreviewable && richMode === "render";
  const isCodeView = Boolean(
    data &&
      (previewKind === "text" || previewKind === "html") &&
      !showRenderedMd &&
      !showRenderedHtml &&
      !data.isImage &&
      !data.isBinary &&
      !data.isDir,
  );
  const downloadHref =
    data?.downloadUrl ||
    (data?.rawUrl &&
      (data.rawUrl.includes("?") ? `${data.rawUrl}&download=1` : `${data.rawUrl}?download=1`));
  return { previewKind, isMd, isHtmlPreviewable, showRenderedMd, showRenderedHtml, isCodeView, downloadHref };
}

function useFileTabInteractions({
  data,
  fileRef,
  parsedDisplayPath,
  isCodeView,
  selRange,
  setSelRange,
}: {
  data: TopicFilePreview | null;
  fileRef: string;
  parsedDisplayPath: string;
  isCodeView: boolean;
  selRange: { start: number; end: number } | null;
  setSelRange: (next: { start: number; end: number } | null) => void;
}) {
  const { L } = useI18n();
  const [copied, setCopied] = useState(false);
  const selStart = selRange ? Math.min(selRange.start, selRange.end) : 0;
  const selEnd = selRange ? Math.max(selRange.start, selRange.end) : 0;

  const displayRef = useMemo(() => {
    const base = data?.relPath || parsedDisplayPath || fileRef;
    if (isCodeView && selStart > 0) {
      return selEnd > selStart ? `${base}:${selStart}-${selEnd}` : `${base}:${selStart}`;
    }
    return base;
  }, [data, parsedDisplayPath, fileRef, isCodeView, selStart, selEnd]);

  const quoteLabel =
    isCodeView && selStart > 0
      ? selEnd > selStart
        ? L(`引用 L${selStart}-${selEnd}`, `Quote L${selStart}-${selEnd}`)
        : L(`引用 L${selStart}`, `Quote L${selStart}`)
      : L("引用", "Quote");

  const handleCopyPath = () => {
    void navigator.clipboard?.writeText(displayRef);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };

  const handleLineClick = (lineNo: number, shiftKey: boolean) => {
    if (shiftKey && selRange) setSelRange({ start: selRange.start, end: lineNo });
    else if (selRange && selRange.start === lineNo && selRange.end === lineNo) setSelRange(null);
    else setSelRange({ start: lineNo, end: lineNo });
  };

  return { copied, selStart, selEnd, displayRef, quoteLabel, handleCopyPath, handleLineClick };
}

function useCenterViewerFullscreen(resetKey: string) {
  const [windowExpanded, setWindowExpanded] = useState(false);

  useEffect(() => {
    setWindowExpanded(false);
  }, [resetKey]);

  const handleEscape = useCallback(() => setWindowExpanded(false), []);
  const desktopTopInset = useWindowFullscreenShell(windowExpanded, handleEscape);
  return { windowExpanded, desktopTopInset, toggleWindowExpanded: () => setWindowExpanded((v) => !v) };
}

function readCodeLineNumber(node: Node): number | null {
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  const lineEl = el?.closest<HTMLElement>("[data-line-no]");
  if (!lineEl) return null;
  const parsed = Number.parseInt(lineEl.dataset.lineNo ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function formatFileFindScopeNotice(data: TopicFilePreview | null, L: ReturnType<typeof useI18n>["L"]): string | null {
  if (!data?.truncated) return null;
  if (data.startLine && data.endLine && data.totalLines) {
    return L(`仅查找当前已加载范围（第 ${data.startLine}–${data.endLine} 行，共 ${data.totalLines} 行）`, `Searching loaded range only (lines ${data.startLine}–${data.endLine} of ${data.totalLines})`);
  }
  return L("仅查找当前已加载范围（大文件已截断）", "Searching loaded range only (file truncated)");
}

function FileTabContent(props: FileTabContentProps) {
  const { topicId, tab, softWrap, onToggleWrap, onOpenFile, onQuoteFile, onQuoteSelection, onOpenWork } = props;
  const { L } = useI18n();
  const focusRowRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const state = useFileTabData(topicId, tab.fileRef);
  const { data, loading, errorInfo, richMode, setRichMode, lightboxOpen, setLightboxOpen } = state;
  const fs = useCenterViewerFullscreen(`${topicId}:${tab.fileRef}`);

  const parsedTabRef = useMemo(() => parseLocalFileRef(tab.fileRef), [tab.fileRef]);
  const modes = resolveFileTabModes(data, tab.title, richMode);
  const provider = useContentProvider(data && !data.isDir ? data.name || tab.title : undefined);

  useEffect(() => {
    if (modes.isCodeView && data && focusRowRef.current) {
      focusRowRef.current.scrollIntoView({ block: "center" });
    }
  }, [data, modes.isCodeView]);

  const canonicalLang = modes.isCodeView ? resolveHighlightLanguage(data?.language ?? "text") : null;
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

  const lines = useMemo(() => {
    if (!data?.content || !modes.isCodeView) return [];
    const lang = canonicalLang ?? undefined;
    return data.content.split("\n").map((raw) => highlightLineSync(raw, lang));
  }, [data, modes.isCodeView, canonicalLang, highlightTick]);

  const actionPath = data?.path || errorInfo?.path || tab.fileRef;
  const ix = useFileTabInteractions({
    data,
    fileRef: tab.fileRef,
    parsedDisplayPath: parsedTabRef.displayPath,
    isCodeView: modes.isCodeView,
    selRange: state.selRange,
    setSelRange: state.setSelRange,
  });

  const canWindowFullscreen = Boolean(
    data &&
      !data.isDir &&
      (modes.showRenderedHtml ||
        modes.showRenderedMd ||
        modes.previewKind === "pdf" ||
        modes.previewKind === "image" ||
        Boolean(provider)),
  );

  const baseFileRef = data?.relPath || parsedTabRef.displayPath || tab.fileRef;
  const canSelectionQuote = Boolean(
    onQuoteSelection &&
      data &&
      !data.isBinary &&
      !data.isDir &&
      !provider &&
      (modes.showRenderedMd || modes.isCodeView),
  );
  const resolveFileQuoteSource = useCallback(
    (range: Range): QuoteSource | null => {
      if (modes.isCodeView) {
        const startEl =
          range.startContainer.nodeType === Node.ELEMENT_NODE
            ? (range.startContainer as Element)
            : range.startContainer.parentElement;
        const endEl =
          range.endContainer.nodeType === Node.ELEMENT_NODE
            ? (range.endContainer as Element)
            : range.endContainer.parentElement;
        if (startEl?.closest(".md-file-ln") && endEl?.closest(".md-file-ln")) {
          return null;
        }
        const lineRange = resolveCodeLineRange(
          readCodeLineNumber(range.startContainer),
          readCodeLineNumber(range.endContainer),
        );
        return { kind: "file", fileRef: formatCodeSelectionFileRef(baseFileRef, lineRange) };
      }
      if (modes.showRenderedMd) {
        return { kind: "file", fileRef: baseFileRef };
      }
      return null;
    },
    [modes.isCodeView, modes.showRenderedMd, baseFileRef],
  );

  const find = useViewerFind(Boolean(!loading && !errorInfo && data && !provider && (modes.isCodeView || modes.showRenderedMd)), viewerRef, bodyRef);

  const viewerNode = (
    <div
      ref={viewerRef}
      className={`center-viewer${fs.windowExpanded ? " is-window-fullscreen" : ""}`}
      style={fs.windowExpanded ? { top: fs.desktopTopInset } : undefined}
      role={fs.windowExpanded ? "dialog" : undefined}
      aria-label={fs.windowExpanded ? L(`${data?.name || tab.title} · 整窗预览`, `${data?.name || tab.title} · Fullscreen`) : undefined}
    >
      <FileTabToolbar
        topicId={topicId}
        tab={tab}
        data={data}
        previewKind={modes.previewKind}
        parsedDisplayPath={parsedTabRef.displayPath}
        actionPath={actionPath}
        displayRef={ix.displayRef}
        downloadHref={modes.downloadHref}
        isMd={modes.isMd}
        isHtmlPreviewable={modes.isHtmlPreviewable}
        isCodeView={modes.isCodeView}
        richMode={richMode}
        softWrap={softWrap}
        selStart={ix.selStart}
        quoteLabel={ix.quoteLabel}
        copied={ix.copied}
        canWindowFullscreen={canWindowFullscreen}
        windowExpanded={fs.windowExpanded}
        onToggleWindowExpanded={fs.toggleWindowExpanded}
        findButton={<ViewerFindButton find={find} label={L("查找内容", "Find in file")} />}
        onRichModeChange={setRichMode}
        onToggleWrap={onToggleWrap}
        onQuoteFile={onQuoteFile}
        onCopyPath={ix.handleCopyPath}
      />
      {find.open && <ViewerFindBar find={find} scopeNotice={formatFileFindScopeNotice(data, L)} />}
      <div ref={bodyRef} className={`center-viewer-body${modes.showRenderedMd ? " is-doc" : ""}`}>
        <FileTabPreviewBody
          topicId={topicId}
          tab={tab}
          data={data}
          loading={loading}
          errorInfo={errorInfo}
          previewKind={modes.previewKind}
          provider={provider}
          parsedDisplayPath={parsedTabRef.displayPath}
          actionPath={actionPath}
          downloadHref={modes.downloadHref}
          showRenderedHtml={modes.showRenderedHtml}
          showRenderedMd={modes.showRenderedMd}
          lines={lines}
          startLine={data?.startLine ?? 1}
          selStart={ix.selStart}
          selEnd={ix.selEnd}
          softWrap={softWrap}
          focusRowRef={focusRowRef}
          onOpenFile={onOpenFile}
          onOpenWork={onOpenWork}
          onOpenLightbox={() => setLightboxOpen(true)}
          onLineClick={ix.handleLineClick}
        />
      </div>
      {canSelectionQuote && onQuoteSelection && (
        <SelectionQuotePopover
          containerRef={bodyRef}
          resolveSource={resolveFileQuoteSource}
          onQuote={onQuoteSelection}
        />
      )}
      {lightboxOpen && data?.isImage && data.rawUrl && (
        <Suspense fallback={null}>
          <ImageLightbox src={data.rawUrl} alt={data.name} fileRef={actionPath} onClose={() => setLightboxOpen(false)} />
        </Suspense>
      )}
    </div>
  );

  if (fs.windowExpanded && typeof document !== "undefined") {
    return createPortal(viewerNode, document.body);
  }
  return viewerNode;
}
