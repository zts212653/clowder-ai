import { WorkLinkPrompt } from "./works/WorkLinkPrompt";
import { ChevronLeft, FileText, Music } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  workHTMLPreviewUrl,
  workVersionRawUrl,
  type Agent,
  type Work,
  type WorkCardRef,
  type WorkVersion,
} from "../lib/api";
import { useI18n } from "../lib/i18n";
import { interceptRemoteDownloadClick } from "../lib/desktopDownload";
import { openExternalLink } from "../lib/openRouter";
import { isOfficeDocument } from "../lib/workFileKind";
import { resolveWorkOpenExternalUrl } from "../lib/workPreviewFit";
import { ImageLightbox } from "./markdown/FilePreviewModal";
import { MarkdownContent } from "./markdown/MarkdownContent";
import { VideoPreviewPlayer } from "./VideoPreviewPlayer";
import { PluginViewFrame } from "../ui/PluginViewFrame";
import { useWorkPreviewData } from "./works/useWorkPreviewData";
import { useWorkPreviewFit } from "./works/useWorkPreviewFit";
import { WorkFitHintBar, WorkFitMenu } from "./works/WorkFitControls";
import {
  formatRelativeWorkTime,
  formatWorkSize,
  getWorkKindLabel,
  WorkMediaIcon,
  WorkRecovery,
} from "./works/workFormat";
import { WorkGallery } from "./works/WorkGallery";
import { WorkPreviewHeader } from "./works/WorkPreviewHeader";
import { workQuote } from "../lib/works";
import { SelectionQuotePopover } from "../ui/SelectionQuotePopover";
import { ViewerFindBar, ViewerFindButton, useViewerFind } from "../ui/ViewerFindBar";
import type { WorkShareContextProps } from "./works/WorkSharePopover";

export {
  formatRelativeWorkTime,
  formatWorkSize,
  getWorkKindLabel,
  WorkMediaIcon,
  WorkRecovery,
};

interface WorkPreviewSurfaceProps {
  workId: string;
  initialWork?: Work | null;
  initialVersion?: number | null;
  agents: Agent[];
  embedded?: boolean;
  onOpenPreviewPlugins?: (fileName: string) => void;
  onWorkResolved?: (work: Work, version: number) => void;
  onOpenLibrary?: (workId: string, version: number) => void;
  onVersionChange?: (version: number) => void;
  onBack?: () => void;
  onJumpToTopic?: (topicId: string, messageId?: string) => void;
  hostId?: string;
  allowWindowFullscreen?: boolean;
  fallbackRef?: WorkCardRef;
  onReturn?: () => void;
  onFeedback?: () => void;
  onQuoteWork?: (work: Work, version: WorkVersion) => void;
  onQuoteSelection?: (quoteBlock: string) => void;
  onWorkUpdated?: (work: Work) => void;
  onWorkDeleted?: (workId: string) => void;
  onOpenWork?: (workId: string, version?: number) => void;
  shareContext?: WorkShareContextProps;
}

function WorkPreviewUnavailableState({
  pending,
  error,
  mediaFailed,
  fallbackRef,
  onBack,
  onReturn,
  onFeedback,
  onRetry,
}: {
  pending: boolean;
  error: string | null;
  mediaFailed: boolean;
  fallbackRef?: WorkCardRef;
  onBack?: () => void;
  onReturn?: () => void;
  onFeedback?: () => void;
  onRetry: () => void;
}) {
  const { L } = useI18n();
  return (
    <section className="work-detail">
      {onBack && (
        <header className="work-detail-head">
          <button type="button" className="work-crumb-back" onClick={onBack}>
            <ChevronLeft size={15} />
            {L("作品", "Works")}
          </button>
        </header>
      )}
      <div className="works-empty" role="status">
        {pending ? (
          <p>{L("正在加载作品…", "Loading work…")}</p>
        ) : (
          <>
            <h3>{L("无法打开作品", "Unable to open work")}</h3>
            <p>
              {(fallbackRef && error && /not found/i.test(error) ? null : error) ||
                (mediaFailed
                  ? L("文件加载失败", "Failed to load file")
                  : L("作品不存在或已被删除", "This work does not exist or has been deleted"))}
            </p>
            <WorkRecovery
              fallbackRef={fallbackRef}
              onReturn={onReturn}
              onFeedback={onFeedback}
              onRetry={onRetry}
            />
          </>
        )}
      </div>
    </section>
  );
}

function WorkPreviewUnsupportedDoc({
  activeVer,
  downloadUrl,
  windowExpanded,
  onExitWindowExpanded,
  onOpenPreviewPlugins,
}: {
  activeVer: WorkVersion;
  downloadUrl: string;
  windowExpanded: boolean;
  onExitWindowExpanded: () => void;
  onOpenPreviewPlugins?: (fileName: string) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="works-empty">
      <FileText size={24} />
      <h3>{L("暂不支持内嵌预览", "Preview unavailable")}</h3>
      <p>
        {L(
          `「${activeVer.fileName}」可下载后用本机应用打开。`,
          `Download “${activeVer.fileName}” to open it locally.`,
        )}
      </p>
      {onOpenPreviewPlugins && isOfficeDocument(activeVer.fileName) && (
        <button
          type="button"
          className="work-act-btn is-primary"
          onClick={() => {
            if (windowExpanded) onExitWindowExpanded();
            onOpenPreviewPlugins(activeVer.fileName);
          }}
        >
          {L("打开预览插件设置", "Preview plugin settings")}
        </button>
      )}
      <a
        className="work-act-btn"
        href={downloadUrl}
        download={activeVer.fileName}
        onClick={(e) => {
          interceptRemoteDownloadClick(e, downloadUrl, activeVer.fileName);
        }}
      >
        {L("下载文件", "Download")}
      </a>
    </div>
  );
}

function WorkPreviewMediaContent({
  work,
  activeVer,
  rawUrl,
  downloadUrl,
  remoteVideoBlocked,
  onRetry,
}: {
  work: Work;
  activeVer: WorkVersion;
  rawUrl: string;
  downloadUrl?: string;
  remoteVideoBlocked?: boolean;
  onRetry?: () => void;
}) {
  const isVideo =
    activeVer.mimeType.startsWith("video/") || /\.(mp4|webm|mov|m4v|ogv)$/i.test(activeVer.fileName);
  return (
    <div className="work-detail-media-wrap">
      {isVideo ? (
        <VideoPreviewPlayer
          src={rawUrl}
          title={activeVer.fileName || work.title}
          sizeBytes={activeVer.sizeBytes}
          downloadHref={remoteVideoBlocked ? undefined : downloadUrl}
          remoteBlocked={remoteVideoBlocked}
          variant="work"
          onRetry={onRetry}
        />
      ) : (
        <div className="work-detail-audio-card">
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <Music size={18} style={{ color: "var(--blue)" }} />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 600, color: "var(--ink-strong)" }}>{work.title}</div>
              <div style={{ fontSize: "0.85714rem", color: "var(--ink-3)" }}>
                {activeVer.fileName} · {formatWorkSize(activeVer.sizeBytes)}
              </div>
            </div>
          </div>
          <audio key={rawUrl} src={rawUrl} controls preload="metadata" />
        </div>
      )}
    </div>
  );
}

function WorkPreviewHtmlStage({
  work,
  harmony,
  activeVer,
  rawUrl,
  shouldProbeHtml,
  textLoading,
  textContent,
  fit,
}: {
  work: Work;
  harmony: boolean;
  activeVer: WorkVersion;
  rawUrl: string;
  shouldProbeHtml: boolean;
  textLoading: boolean;
  textContent: string | null;
  fit: ReturnType<typeof useWorkPreviewFit>;
}) {
  const { L } = useI18n();
  if (shouldProbeHtml && (harmony || textLoading) && textContent === null) {
    return (
      <div className="works-empty" role="status">
        <p>{L("正在加载作品…", "Loading work…")}</p>
      </div>
    );
  }
  if (harmony && !shouldProbeHtml) {
    return <div className="works-empty" role="status">
      {L("作品超过 8 MB，请用上方下载按钮保存原文件", "Over 8 MB. Use Download above to save the original.")}
    </div>;
  }
  const scaledBox =
    fit.htmlFit.scaled && fit.htmlFit.scaledWidth && fit.htmlFit.scaledHeight
      ? { width: fit.htmlFit.scaledWidth, height: fit.htmlFit.scaledHeight }
      : undefined;
  return (
    <div className={scaledBox ? "work-fit-frame-wrap" : "work-fit-frame-plain"} style={scaledBox}>
      <iframe
        ref={fit.htmlIframeRef}
        key={`${work.id}-${activeVer.version}`}
        src={harmony ? "/work-frame.html" : fit.htmlPreviewSrcDoc === null ? rawUrl : undefined}
        srcDoc={harmony ? undefined : fit.htmlPreviewSrcDoc ?? undefined}
        title={work.title}
        className="work-detail-iframe"
        style={
          fit.htmlFit.scaled && fit.htmlFit.virtualWidth && fit.htmlFit.virtualHeight
            ? {
                width: fit.htmlFit.virtualWidth,
                height: fit.htmlFit.virtualHeight,
                transform: `scale(${fit.htmlFit.scale})`,
              }
            : undefined
        }
        sandbox={harmony ? "allow-scripts" : "allow-scripts allow-downloads"}
        allowFullScreen
        allow="fullscreen *"
      />
      {harmony && fit.htmlPreviewSrcDoc !== null && (
        <WorkLinkPrompt key={`${work.id}-${activeVer.version}`} frame={fit.htmlIframeRef} html={fit.htmlPreviewSrcDoc} />
      )}
    </div>
  );
}

interface WorkPreviewStageContentProps {
  work: Work;
  activeVer: WorkVersion;
  rawUrl: string;
  htmlMode: "preview" | "source";
  isHtmlPreview: boolean;
  data: ReturnType<typeof useWorkPreviewData>;
  fit: ReturnType<typeof useWorkPreviewFit>;
  fallbackRef?: WorkCardRef;
  downloadUrl: string;
  onOpenPreviewPlugins?: (fileName: string) => void;
  onOpenWork?: (workId: string, version?: number) => void;
  onOpenImageZoom: () => void;
}

function WorkPreviewStageContent(p: WorkPreviewStageContentProps) {
  const { L } = useI18n();
  const { work, activeVer, rawUrl, htmlMode, isHtmlPreview, data, fit } = p;
  const { activeKind, docKind, provider, shouldProbeHtml, textContent, textLoading } = data;
  const verKind = activeKind ?? work.kind;
  if (activeVer.items && activeVer.items.length > 1) {
    return <WorkGallery key={`${work.id}:${activeVer.version}`} workId={work.id}
      version={activeVer} items={activeVer.items} hostId={data.hostId} />;
  }

  return (
    <>
      {isHtmlPreview && (
        // Remount both ends of the one-shot channel on each read, including cached retries.
        <WorkPreviewHtmlStage
          key={data.harmony ? data.textRevision : undefined}
          harmony={data.harmony}
          work={work}
          activeVer={activeVer}
          rawUrl={rawUrl}
          shouldProbeHtml={shouldProbeHtml}
          textLoading={textLoading}
          textContent={textContent}
          fit={fit}
        />
      )}
      {verKind === "html" && htmlMode === "source" && (
        <pre className="work-detail-code">{textLoading ? L("正在读取源码…", "Loading source…") : textContent ?? ""}</pre>
      )}
      {verKind === "image" && (
        <div className="work-detail-image-wrap">
          <img
            src={rawUrl}
            onError={p.fallbackRef ? () => data.setError(L("图片加载失败", "Image failed to load")) : undefined}
            alt={work.title}
            title={L("点击放大查看", "Click to zoom")}
            onClick={p.onOpenImageZoom}
          />
        </div>
      )}
      {docKind === "pdf" && (
        <iframe key={`${work.id}-${activeVer.version}-pdf`} src={rawUrl} title={work.title} className="work-detail-iframe" />
      )}
      {docKind === "content_provider" && provider && (
        <PluginViewFrame
          mode="content_provider"
          pluginId={provider.pluginId}
          entry={provider.entry}
          title={provider.title}
          source={{ url: rawUrl, name: activeVer.fileName, size: activeVer.sizeBytes }}
          className="work-detail-iframe"
          onOpenWork={p.onOpenWork}
        />
      )}
      {(docKind === "text" || docKind === "markdown") &&
        (textLoading ? (
          <div className="works-empty"><p>{L("正在读取文档内容…", "Loading document…")}</p></div>
        ) : docKind === "markdown" ? (
          <div className="work-detail-doc">
            <MarkdownContent content={textContent ?? ""} topicId={work.topicId || ""} disableMentions />
          </div>
        ) : (
          <pre className="work-detail-code">{textContent ?? ""}</pre>
        ))}
      {docKind === "unsupported" && (
        <WorkPreviewUnsupportedDoc
          activeVer={activeVer}
          downloadUrl={p.downloadUrl}
          windowExpanded={fit.windowExpanded}
          onExitWindowExpanded={() => fit.setWindowExpanded(false)}
          onOpenPreviewPlugins={p.onOpenPreviewPlugins}
        />
      )}
      {verKind === "media" && (
        <WorkPreviewMediaContent
          work={work}
          activeVer={activeVer}
          rawUrl={rawUrl}
          downloadUrl={p.downloadUrl}
          remoteVideoBlocked={data.remoteVideoBlocked}
          onRetry={data.triggerRetry}
        />
      )}
      {verKind !== "html" && verKind !== "image" && verKind !== "doc" && verKind !== "media" && (
        <div className="works-empty">
          <FileText size={24} />
          <p>{L("该文件类型暂不支持内嵌预览，请点击右上角下载查看。", "Inline preview isn't supported for this file type. Use Download in the top-right corner.")}</p>
        </div>
      )}
    </>
  );
}

function buildWorkSurfaceViewMeta({
  work,
  activeVer,
  rawUrl,
  htmlMode,
  embedded,
  agentMap,
  data,
  fit,
  L,
}: {
  work: Work;
  activeVer: WorkVersion;
  rawUrl: string;
  htmlMode: "preview" | "source";
  embedded?: boolean;
  agentMap: Map<string, Agent>;
  data: ReturnType<typeof useWorkPreviewData>;
  fit: ReturnType<typeof useWorkPreviewFit>;
  L: ReturnType<typeof useI18n>["L"];
}) {
  const activeKind = data.activeKind ?? work.kind;
  const externalPreviewUrl = resolveWorkOpenExternalUrl(
    activeKind === "html" ? workHTMLPreviewUrl(work.id, activeVer.version) : rawUrl,
  );
  const canOpenDetached = !data.harmony && Boolean(externalPreviewUrl && !rawUrl.startsWith("blob:"));
  const handleOpenDetached = () => {
    if (!externalPreviewUrl) return;
    void openExternalLink(externalPreviewUrl);
  };
  const downloadUrl = data.remoteVideoBlocked
    ? ""
    : rawUrl.startsWith("blob:")
      ? rawUrl
      : workVersionRawUrl(work.id, activeVer.version, true);
  const authorAgent = activeVer.agentId
    ? agentMap.get(activeVer.agentId)
    : work.agentId
      ? agentMap.get(work.agentId)
      : undefined;
  const authorName =
    authorAgent?.displayName || activeVer.agentName || work.agentName || L("成员", "Member");
  const isHtmlPreview = activeKind === "html" && htmlMode === "preview";
  const isCompactEmbedded = Boolean(embedded && !fit.windowExpanded);
  const fitButtonLabel =
    fit.htmlFit.scaled && fit.fitMode === "auto"
      ? L(`适配 ${Math.round(fit.htmlFit.scale * 100)}%`, `Fit ${Math.round(fit.htmlFit.scale * 100)}%`)
      : fit.htmlFit.label;
  const surfaceClassName = fit.windowExpanded
    ? "work-detail is-window-fullscreen"
    : embedded
      ? "work-detail is-embedded"
      : "work-detail";

  return {
    canOpenDetached,
    handleOpenDetached,
    downloadUrl,
    authorAgent,
    authorName,
    isHtmlPreview,
    activeKind,
    isCompactEmbedded,
    fitButtonLabel,
    surfaceClassName,
  };
}

interface WorkPreviewSurfaceFrameProps {
  work: Work;
  activeVer: WorkVersion;
  versions: WorkVersion[];
  rawUrl: string;
  htmlMode: "preview" | "source";
  imageZoomOpen: boolean;
  allowWindowFullscreen: boolean;
  embedded?: boolean;
  fallbackRef?: WorkCardRef;
  data: ReturnType<typeof useWorkPreviewData>;
  fit: ReturnType<typeof useWorkPreviewFit>;
  meta: ReturnType<typeof buildWorkSurfaceViewMeta>;
  onHtmlModeChange: (mode: "preview" | "source") => void;
  onVersionChange?: (version: number) => void;
  onBack?: () => void;
  onJumpToTopic?: (topicId: string, messageId?: string) => void;
  onQuoteWork?: (work: Work, version: WorkVersion) => void;
  onQuoteSelection?: (quoteBlock: string) => void;
  onOpenLibrary?: (workId: string, version: number) => void;
  onOpenPreviewPlugins?: (fileName: string) => void;
  onOpenWork?: (workId: string, version?: number) => void;
  onOpenImageZoom: () => void;
  onCloseImageZoom: () => void;
  shareContext?: WorkShareContextProps;
}

function WorkPreviewSurfaceFrame(p: WorkPreviewSurfaceFrameProps) {
  const { L } = useI18n();
  const { work, activeVer, versions, rawUrl, htmlMode, imageZoomOpen, allowWindowFullscreen, data, fit, meta } = p;
  const surfaceRef = useRef<HTMLElement>(null);
  const isGallery = (activeVer.items?.length ?? 0) > 1;
  const isDirectTextSurface =
    !isGallery &&
    !data.textLoading &&
    (data.docKind === "markdown" ||
      data.docKind === "text" ||
      (meta.activeKind === "html" && htmlMode === "source"));
  const canSelectionQuote = Boolean(p.onQuoteSelection && isDirectTextSurface);
  const find = useViewerFind(isDirectTextSurface, surfaceRef, fit.stageRef);
  const workQuoteToken = useMemo(() => workQuote(work, activeVer.version), [work, activeVer.version]);
  const resolveWorkQuoteSource = useCallback(
    () => ({ kind: "work" as const, workToken: workQuoteToken }),
    [workQuoteToken],
  );
  return (
    <section
      ref={surfaceRef}
      className={meta.surfaceClassName}
      style={fit.windowExpanded ? { top: fit.desktopTopInset } : undefined}
      role={fit.windowExpanded ? "dialog" : undefined}
      aria-label={fit.windowExpanded ? L(`${work.title} · 整窗预览`, `${work.title} · Fullscreen`) : undefined}
    >
      <WorkPreviewHeader
        work={work}
        activeVer={activeVer}
        activeKind={meta.activeKind}
        versions={versions}
        embedded={p.embedded}
        windowExpanded={fit.windowExpanded}
        isCompactEmbedded={meta.isCompactEmbedded}
        fallbackRef={p.fallbackRef}
        titleDraft={data.titleDraft}
        onTitleDraftChange={data.setTitleDraft}
        onCommitTitle={() => void data.commitTitle()}
        onSelectVersion={(version) => {
          data.setSelectedVersion(version);
          p.onVersionChange?.(version);
        }}
        htmlMode={htmlMode}
        onHtmlModeChange={p.onHtmlModeChange}
        isHtmlPreview={meta.isHtmlPreview}
        fitBtnRef={fit.fitBtnRef}
        fitScaled={fit.htmlFit.scaled}
        fitMenuOpen={fit.fitMenuOpen}
        fitButtonLabel={meta.fitButtonLabel}
        onToggleFitMenu={() => fit.setFitMenuOpen((v) => !v)}
        findButton={<ViewerFindButton find={find} label={L("查找作品内容", "Find in work")} className="icon-btn" iconSize={14} />}
        onBack={p.onBack}
        onJumpToTopic={p.onJumpToTopic}
        onQuoteWork={p.onQuoteWork}
        allowWindowFullscreen={allowWindowFullscreen}
        onToggleWindowExpanded={fit.toggleWindowExpanded}
        onExitWindowExpanded={() => fit.setWindowExpanded(false)}
        canOpenDetached={meta.canOpenDetached}
        onOpenDetached={meta.handleOpenDetached}
        downloadUrl={meta.downloadUrl}
        onOpenLibrary={p.onOpenLibrary}
        onDeleteWork={() => void data.deleteCurrentWork()}
        onRefreshWork={data.triggerRetry}
        authorAgent={meta.authorAgent}
        authorName={meta.authorName}
        shareContext={p.shareContext}
      />
      {find.open && <ViewerFindBar find={find} />}
      <div className="work-detail-stage-wrap">
        <div ref={fit.stageRef} className={`work-detail-stage${meta.isHtmlPreview && fit.htmlFit.scaled ? " is-fit-canvas" : ""}`}>
          <WorkPreviewStageContent
            work={work}
            activeVer={activeVer}
            rawUrl={rawUrl}
            htmlMode={htmlMode}
            isHtmlPreview={meta.isHtmlPreview}
            data={data}
            fit={fit}
            fallbackRef={p.fallbackRef}
            downloadUrl={meta.downloadUrl}
            onOpenPreviewPlugins={p.onOpenPreviewPlugins}
            onOpenWork={p.onOpenWork}
            onOpenImageZoom={p.onOpenImageZoom}
          />
        </div>
        {canSelectionQuote && p.onQuoteSelection && (
          <SelectionQuotePopover
            containerRef={fit.stageRef}
            resolveSource={resolveWorkQuoteSource}
            onQuote={p.onQuoteSelection}
          />
        )}
        {allowWindowFullscreen && meta.isHtmlPreview && !fit.fitHintDismissed && (
          <WorkFitHintBar
            showQuietHint={fit.htmlFit.showQuietHint}
            scale={fit.htmlFit.scale}
            onToggleWindowExpanded={fit.toggleWindowExpanded}
            onSelectFitMode={fit.selectFitMode}
            onDismiss={() => fit.setFitHintDismissed(true)}
          />
        )}
      </div>
      <WorkFitMenu open={fit.fitMenuOpen} pos={fit.fitMenuPos} menuRef={fit.fitMenuRef} fitMode={fit.fitMode} onSelectFitMode={fit.selectFitMode} />
      {imageZoomOpen && meta.activeKind === "image" && <ImageLightbox hideSaveWork src={rawUrl} alt={work.title} onClose={p.onCloseImageZoom} />}
    </section>
  );
}

export function WorkPreviewSurface(props: WorkPreviewSurfaceProps) {
  const { L } = useI18n();
  const allowWindowFullscreen = props.allowWindowFullscreen ?? true;
  const [htmlMode, setHtmlMode] = useState<"preview" | "source">("preview");
  const [imageZoomOpen, setImageZoomOpen] = useState(false);

  const resetKey = `${props.initialVersion ?? ""}:${props.hostId ?? ""}:${props.fallbackRef?.workId ?? ""}:${props.fallbackRef?.version ?? ""}`;
  useEffect(() => {
    setHtmlMode("preview");
    setImageZoomOpen(false);
  }, [props.workId, resetKey]);

  const data = useWorkPreviewData({
    workId: props.workId,
    initialWork: props.initialWork ?? null,
    initialVersion: props.initialVersion,
    hostId: props.hostId,
    fallbackRef: props.fallbackRef,
    htmlMode,
    onWorkResolved: props.onWorkResolved,
    onWorkUpdated: props.onWorkUpdated,
    onWorkDeleted: props.onWorkDeleted,
  });

  const fit = useWorkPreviewFit({
    workId: props.workId,
    workKind: data.activeKind ?? data.work?.kind,
    activeWorkId: data.work?.id,
    activeVersion: data.activeVer?.version,
    htmlMode,
    harmony: data.harmony,
    shouldProbeHtml: data.shouldProbeHtml,
    textContent: data.textContent,
    resetKey: `${resetKey}:${data.retry}`,
  });

  const agentMap = useMemo(() => new Map(props.agents.map((a) => [a.id, a])), [props.agents]);
  const { work, activeVer, versions, media } = data;

  const missingItems = (activeVer?.itemCount ?? 0) > 1 && !activeVer?.items?.length;
  if (data.error || !work || !activeVer || missingItems || media.loading || media.failed) {
    const pending = !data.error && (media.loading || (data.loading && (!activeVer || missingItems)));
    return (
      <WorkPreviewUnavailableState
        pending={pending}
        error={data.error}
        mediaFailed={media.failed}
        fallbackRef={props.fallbackRef}
        onBack={props.onBack}
        onReturn={props.onReturn}
        onFeedback={props.onFeedback}
        onRetry={data.triggerRetry}
      />
    );
  }

  const rawUrl = media.resolvedUrl;
  const meta = buildWorkSurfaceViewMeta({
    work,
    activeVer,
    rawUrl,
    htmlMode,
    embedded: props.embedded,
    agentMap,
    data,
    fit,
    L,
  });

  const surfaceNode = (
    <WorkPreviewSurfaceFrame
      work={work}
      activeVer={activeVer}
      versions={versions}
      rawUrl={rawUrl}
      htmlMode={htmlMode}
      imageZoomOpen={imageZoomOpen}
      allowWindowFullscreen={allowWindowFullscreen}
      embedded={props.embedded}
      fallbackRef={props.fallbackRef}
      data={data}
      fit={fit}
      meta={meta}
      onHtmlModeChange={setHtmlMode}
      onVersionChange={props.onVersionChange}
      onBack={props.onBack}
      onJumpToTopic={props.onJumpToTopic}
      onQuoteWork={props.onQuoteWork}
      onQuoteSelection={props.onQuoteSelection}
      onOpenLibrary={props.onOpenLibrary}
      onOpenPreviewPlugins={props.onOpenPreviewPlugins}
      onOpenWork={props.onOpenWork}
      onOpenImageZoom={() => setImageZoomOpen(true)}
      onCloseImageZoom={() => setImageZoomOpen(false)}
      shareContext={props.shareContext}
    />
  );

  if (fit.windowExpanded && typeof document !== "undefined") {
    return createPortal(surfaceNode, document.body);
  }
  return surfaceNode;
}
