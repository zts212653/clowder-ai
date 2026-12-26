import hljs from "highlight.js/lib/common";
import { Music } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useWindowFullscreenShell } from "../ui/useWindowFullscreen";
import { ApiError, api, type Agent, type TopicFilePreview, type TreeListing } from "../lib/api";
import { isRSIReportPath } from "../lib/fsWatchCoordinator";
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
import { ImageLightbox } from "./markdown/FilePreviewModal";
import { MarkdownContent } from "./markdown/MarkdownContent";
import { VideoPreviewPlayer } from "./VideoPreviewPlayer";
import { relayClient } from "../lib/relayClient";
import { REMOTE_TUNNEL_MAX_VIDEO_BYTES } from "../lib/fileRef";
import { PluginViewFrame, useContentProvider } from "../ui/PluginViewFrame";
import { SelectionQuotePopover } from "../ui/SelectionQuotePopover";
import "./CenterTabViewer.css";

export { makeDiffCenterTab, makeFileCenterTab, makeWorkCenterTab, type CenterTab } from "../lib/workbenchTabs";

function isMarkdownFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".markdown") || lower.endsWith(".mdx");
}

function highlightLine(line: string, lang: string): string {
  if (!line) return " ";
  try {
    if (lang && lang !== "text" && hljs.getLanguage(lang)) {
      return hljs.highlight(line, { language: lang, ignoreIllegals: true }).value;
    }
  } catch {
    // ignore highlight errors
  }
  return line.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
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
  fsReconnectTick?: number;
  subscribeFSTree?: (listener: (listing: TreeListing) => void) => () => void;
  setFSWatchPaths?: (sourceKey: string, paths: string[]) => Promise<Record<string, TreeListing>>;
  onOpenFile: (fileRef: string) => void;
  onQuoteFile: (refText: string) => void;
  onQuoteSelection?: (quoteBlock: string) => void;
  onOpenWork?: (workId: string, version?: number) => void;
}

export function CenterTabViewer({
  topicId,
  tab,
  agents,
  fsReconnectTick,
  subscribeFSTree,
  setFSWatchPaths,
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
      fsReconnectTick={fsReconnectTick}
      subscribeFSTree={subscribeFSTree}
      setFSWatchPaths={setFSWatchPaths}
      softWrap={softWrap}
      onToggleWrap={toggleWrap}
      onOpenFile={onOpenFile}
      onQuoteFile={onQuoteFile}
      onQuoteSelection={onQuoteSelection}
      onOpenWork={onOpenWork}
    />
  );
}

function normWatchDir(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function useFileTabData(
  topicId: string,
  fileRef: string,
  fsReconnectTick = 0,
  subscribeFSTree?: (listener: (listing: TreeListing) => void) => () => void,
  setFSWatchPaths?: (sourceKey: string, paths: string[]) => Promise<Record<string, TreeListing>>,
) {
  const [data, setData] = useState<TopicFilePreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorInfo, setErrorInfo] = useState<FileTabErrorInfo | null>(null);
  const [richMode, setRichMode] = useState<"render" | "source">("render");
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [selRange, setSelRange] = useState<{ start: number; end: number } | null>(null);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const loadedTargetRef = useRef("");

  useEffect(() => {
    const targetKey = `${topicId}\0${fileRef}`;
    const isSilentRefresh = loadedTargetRef.current === targetKey && refreshSeq > 0;
    let cancelled = false;
    if (!isSilentRefresh) {
      setLoading(true);
      setErrorInfo(null);
      setData(null);
      setSelRange(null);
      setLightboxOpen(false);
    }

    void api
      .getTopicFile(topicId, fileRef)
      .then((res) => {
        if (cancelled) return;
        loadedTargetRef.current = targetKey;
        setData(res);
        setErrorInfo(null);
        if (!isSilentRefresh) {
          if (res.focusStart && res.focusStart > 0) {
            const fs = res.focusStart;
            const fe = res.focusEnd && res.focusEnd >= fs ? res.focusEnd : fs;
            setSelRange({ start: fs, end: fe });
            setRichMode("source");
          } else {
            setSelRange(null);
            setRichMode("render");
          }
        }
      })
      .catch((e) => {
        if (cancelled || isSilentRefresh) return;
        if (e instanceof ApiError) {
          setErrorInfo({ message: e.message, code: e.code, path: e.path });
        } else {
          setErrorInfo({ message: e instanceof Error ? e.message : String(e) });
        }
      })
      .finally(() => {
        if (!cancelled && !isSilentRefresh) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [topicId, fileRef, refreshSeq]);

  const watchDir =
    data?.path && !data.isDir && isRSIReportPath(data.path)
      ? parentDirOfPath(data.path)
      : "";
  useEffect(() => {
    if (!watchDir || !setFSWatchPaths || !subscribeFSTree || relayClient.isRemoteMode()) return;
    const targetNorm = normWatchDir(watchDir);
    let debounceTimer: number | null = null;
    void setFSWatchPaths("rsi-viewer", [watchDir]).catch(() => {});
    const unsubscribe = subscribeFSTree((listing) => {
      if (normWatchDir(listing.path) !== targetNorm) return;
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null;
        setRefreshSeq((n) => n + 1);
      }, 300);
    });
    return () => {
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      unsubscribe();
      void setFSWatchPaths("rsi-viewer", []).catch(() => {});
    };
  }, [watchDir, fsReconnectTick, subscribeFSTree, setFSWatchPaths]);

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
    refreshSeq,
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
  refreshSeq: number;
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
  if (previewKind === "image" && data.rawUrl) {
    return (
      <div className="center-viewer-img-wrap">
        <img
          src={data.rawUrl}
          alt={data.name}
          title={L("点击放大查看（右键更多操作）", "Click to zoom (right-click for more)")}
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
    return <iframe src={data.rawUrl} title={data.name} className="center-viewer-embed" />;
  }
  if (previewKind === "video" && data.rawUrl) {
    const remoteBlocked = relayClient.isRemoteMode() && data.size > REMOTE_TUNNEL_MAX_VIDEO_BYTES;
    return (
      <div className="center-viewer-media-wrap">
        <VideoPreviewPlayer
          src={data.rawUrl}
          title={data.name}
          sizeBytes={data.size}
          downloadHref={remoteBlocked ? undefined : downloadHref}
          remoteBlocked={remoteBlocked}
          variant="viewer"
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
      <audio controls src={data.rawUrl} className="center-viewer-audio" />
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
  if (showRenderedHtml && data?.sandboxUrl) {
    const htmlSrc = props.refreshSeq > 0
      ? `${data.sandboxUrl}${data.sandboxUrl.includes("?") ? "&" : "?"}v=${props.refreshSeq}`
      : data.sandboxUrl;
    return (
      <iframe
        src={htmlSrc}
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
  fsReconnectTick?: number;
  subscribeFSTree?: (listener: (listing: TreeListing) => void) => () => void;
  setFSWatchPaths?: (sourceKey: string, paths: string[]) => Promise<Record<string, TreeListing>>;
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
  const isHtmlPreviewable = Boolean(data && previewKind === "html" && data.sandboxUrl);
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

function FileTabContent(props: FileTabContentProps) {
  const {
    topicId, tab, fsReconnectTick, subscribeFSTree, setFSWatchPaths,
    softWrap, onToggleWrap, onOpenFile, onQuoteFile, onQuoteSelection, onOpenWork,
  } = props;
  const { L } = useI18n();
  const focusRowRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const state = useFileTabData(topicId, tab.fileRef, fsReconnectTick, subscribeFSTree, setFSWatchPaths);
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

  const lines = useMemo(() => {
    if (!data?.content || !modes.isCodeView) return [];
    const lang = data.language ?? "text";
    return data.content.split("\n").map((raw) => highlightLine(raw, lang));
  }, [data, modes.isCodeView]);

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

  const viewerNode = (
    <div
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
        onRichModeChange={setRichMode}
        onToggleWrap={onToggleWrap}
        onQuoteFile={onQuoteFile}
        onCopyPath={ix.handleCopyPath}
      />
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
          refreshSeq={state.refreshSeq}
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
        <ImageLightbox src={data.rawUrl} alt={data.name} fileRef={actionPath} onClose={() => setLightboxOpen(false)} />
      )}
    </div>
  );

  if (fs.windowExpanded && typeof document !== "undefined") {
    return createPortal(viewerNode, document.body);
  }
  return viewerNode;
}
