import "../styles/works.css";
import "./WorkCard.css";
import { workCardHoverOrigin, workCardSecondaryLabel, workDocPreview } from "../lib/workFileKind";
import { FileText, Film, Globe, Music, Play, Send } from "lucide-react";
import { ChatBubbleIcon } from "../ui/ChatBubbleIcon";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { workHTMLPreviewUrl, workVersionRawUrl, worksApi, type Agent, type Work, type WorkCover, type WorkVersion } from "../lib/api";
import { openContextMenuFromEvent } from "../lib/contextMenu";
import { useI18n } from "../lib/i18n";
import { buildWorkContextMenuItems } from "../lib/works";
import { relayClient } from "../lib/relayClient";
import {
  VIDEO_THUMB_OBSERVER_ROOT_MARGIN,
  VIDEO_THUMB_TIMEOUT_MS,
  computeVideoSeekTime,
  computeVideoThumbDimensions,
  formatVideoDuration,
  isPptxFile,
  normalizePptxCover,
  pickCoverColors,
  pptxCoverCache,
  videoDecodeQueue,
  videoThumbCache,
  workCoverCacheKey,
  type QueueTaskContext,
  type VideoThumbEntry,
} from "../lib/workCardCover";
import { computeHtmlThumbLayout, observeHtmlThumbVisibility } from "../lib/workThumbScale";
import { AVATAR_SIZE, AgentAvatar } from "../ui/AgentAvatar";
import { RelayImage } from "../ui/RelayImage";
import { formatRelativeWorkTime, formatWorkSize, getWorkKindLabel } from "../lib/workFormat";

const AUDIO_WAVE_HEIGHTS = [16, 30, 42, 22, 38, 28, 18, 36, 44, 26, 20, 34, 24, 14];

/** Lazy scaled preview for HTML works — local only (remote blobs lack server CSP headers). */
function LazyHtmlThumb({ src, title }: { src: string; title: string }) {
  const isRemote = relayClient.isRemoteMode();
  const hostRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [measured, setMeasured] = useState(false);

  useEffect(() => {
    if (isRemote) return;
    const el = hostRef.current;
    if (!el) return;
    return observeHtmlThumbVisibility(el, (nextVisible) => {
      setVisible((prev) => (prev === nextVisible ? prev : nextVisible));
    });
  }, [isRemote]);

  useLayoutEffect(() => {
    const el = hostRef.current;
    if (isRemote || !el || !visible) return;
    let lastWidth = 0;
    let lastHeight = 0;
    const update = ({ width, height }: DOMRectReadOnly) => {
      const w = Math.ceil(width);
      const h = Math.ceil(height);
      if (w === lastWidth && h === lastHeight) return;
      const layout = computeHtmlThumbLayout(w, h);
      if (!layout) return;
      el.style.setProperty("--work-html-thumb-w", layout.frameWidth + "px");
      el.style.setProperty("--work-html-thumb-h", layout.frameHeight + "px");
      el.style.setProperty("--work-html-thumb-scale", String(layout.scale));
      if (!lastWidth) setMeasured(true);
      lastWidth = w;
      lastHeight = h;
    };
    const measure = () => update(el.getBoundingClientRect());
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(([entry]) => update(entry.contentRect));
    observer.observe(el);
    return () => observer.disconnect();
  }, [isRemote, visible]);

  return (
    <div ref={hostRef} className="work-html-thumb-host">
      {!isRemote && visible && measured && src ? (
        <iframe
          src={src}
          title={title}
          className="work-html-thumb-frame"
          sandbox="allow-scripts"
          loading="lazy"
          scrolling="no"
          tabIndex={-1}
        />
      ) : (
        <div className="work-media-thumb">
          <Globe size={20} />
        </div>
      )}
    </div>
  );
}

function captureVideoFrame(src: string, ctx: QueueTaskContext): Promise<VideoThumbEntry | null> {
  return new Promise((resolve) => {
    if (ctx.isCancelled() || typeof document === "undefined") { resolve(null); return; }
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "metadata";
    let settled = false, seekStarted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (entry: VideoThumbEntry | null) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      video.removeEventListener("loadedmetadata", onLoadedMetadata);
      video.removeEventListener("seeked", drawFrame);
      video.removeEventListener("error", onError);
      try { video.pause(); video.removeAttribute("src"); video.load(); } catch { /* detached */ }
      resolve(entry);
    };
    const drawFrame = () => {
      if (ctx.isCancelled()) { finish(null); return; }
      const dims = computeVideoThumbDimensions(video.videoWidth, video.videoHeight);
      if (!dims) { finish(null); return; }
      try {
        const canvas = document.createElement("canvas");
        canvas.width = dims.width; canvas.height = dims.height;
        const g = canvas.getContext("2d");
        if (!g) { finish(null); return; }
        g.drawImage(video, 0, 0, dims.width, dims.height);
        const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined;
        finish({ dataUrl: canvas.toDataURL("image/jpeg", 0.72), duration, isPortrait: dims.isPortrait });
      } catch { finish(null); }
    };
    const onLoadedMetadata = () => {
      if (ctx.isCancelled()) { finish(null); return; }
      if (seekStarted) return;
      seekStarted = true;
      const target = computeVideoSeekTime(video.duration);
      if (target <= 0) { drawFrame(); return; }
      try { video.currentTime = target; } catch { drawFrame(); }
    };
    const onError = () => finish(null);

    ctx.onCancel(() => finish(null));
    timer = setTimeout(() => finish(null), VIDEO_THUMB_TIMEOUT_MS);
    video.addEventListener("loadedmetadata", onLoadedMetadata);
    video.addEventListener("seeked", drawFrame);
    video.addEventListener("error", onError);
    video.src = src;
  });
}

function VideoFallbackThumb({ fileName, sizeBytes, fallbackLabel }: { fileName?: string; sizeBytes: number; fallbackLabel: string }) {
  return (
    <div className="work-media-thumb">
      <Film size={22} />
      <span className="work-media-thumb-name">{fileName || fallbackLabel}</span>
      {sizeBytes > 0 && <span className="work-media-thumb-size">{formatWorkSize(sizeBytes)}</span>}
    </div>
  );
}

/** Lazy serial video thumbnail extractor (local only; releases off-screen image state & cancels running decode). */
function LazyVideoThumb({ work, src }: { work: Work; src: string }) {
  const { L } = useI18n();
  const latest = work.latest;
  const isRemote = relayClient.isRemoteMode();
  const hostId = isRemote ? relayClient.getActiveHostId() : "";
  const cacheKey = workCoverCacheKey(hostId, work.id, latest?.version ?? 0);
  const hostRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [entry, setEntry] = useState<VideoThumbEntry | null>(null);

  useEffect(() => {
    if (isRemote || !src) return;
    const el = hostRef.current;
    if (!el) return;
    return observeHtmlThumbVisibility(
      el,
      (v) => setVisible((prev) => (prev === v ? prev : v)),
      VIDEO_THUMB_OBSERVER_ROOT_MARGIN,
    );
  }, [isRemote, src]);

  useEffect(() => {
    if (isRemote || !visible || !src) { setEntry(null); return; }
    const cached = videoThumbCache.get(cacheKey);
    if (cached) { setEntry(cached); return; }
    let alive = true;
    const queued = videoDecodeQueue.enqueue(async (ctx) => {
      if (!alive || ctx.isCancelled()) return;
      const result = await captureVideoFrame(src, ctx);
      if (result && !ctx.isCancelled()) {
        videoThumbCache.set(cacheKey, result);
        if (alive) setEntry(result);
      }
    });
    return () => { alive = false; queued.cancel(); };
  }, [isRemote, visible, src, cacheKey]);

  if (isRemote) {
    return <VideoFallbackThumb fileName={latest?.fileName} sizeBytes={latest?.sizeBytes ?? 0} fallbackLabel={L("视频作品", "Video")} />;
  }
  const durationText = formatVideoDuration(entry?.duration);
  return (
    <div ref={hostRef} className={entry?.isPortrait ? "work-video-thumb is-portrait" : "work-video-thumb"}>
      {entry ? (
        <>
          <img src={entry.dataUrl} alt={work.title} loading="lazy" />
          <WorkExtra duration={durationText || L("视频", "Video")} />
        </>
      ) : (
        <VideoFallbackThumb fileName={latest?.fileName} sizeBytes={latest?.sizeBytes ?? 0} fallbackLabel={L("视频作品", "Video")} />
      )}
    </div>
  );
}

function DocFallbackThumb({ work, hostRef }: { work: Work; hostRef?: React.RefObject<HTMLDivElement | null> }) {
  const { L } = useI18n();
  const latest = work.latest;
  const { lead, body, kind, ext } = workDocPreview(
    latest?.fileName,
    latest?.mimeType,
    latest?.excerpt,
    work.title,
  );
  const showCompactFoot = (kind === "markdown" || kind === "text") && !!body;
  const size = formatWorkSize(latest?.sizeBytes ?? 0);
  return (
    <div ref={hostRef} className={showCompactFoot ? "work-doc-thumb is-editorial" : "work-doc-thumb"}>
      <div className="work-doc-thumb-page">
        {lead && <div className="work-doc-thumb-lead">{lead}</div>}
        {body && <div className="work-doc-thumb-copy">{body}</div>}
        {showCompactFoot ? (
          <div className="work-doc-thumb-foot">
            {ext && <span className="work-doc-ext-badge">{ext}</span>}
            {size && <small>{size}</small>}
          </div>
        ) : (
          <>
            <div className="work-doc-thumb-head">
              <FileText size={13} style={{ color: "var(--amber)", flexShrink: 0 }} />
              <span>{latest?.fileName || work.title}</span>
            </div>
            <div className="work-doc-thumb-size">
              {kind === "pdf" ? L("PDF 文档 · " + size, "PDF · " + size) : size}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** Lazy PPTX slide-summary cover fetched via immutable version cover endpoint. */
function LazyPptxCover({ work }: { work: Work }) {
  const latest = work.latest;
  const hostId = relayClient.isRemoteMode() ? relayClient.getActiveHostId() : "";
  const cacheKey = workCoverCacheKey(hostId, work.id, latest?.version ?? 0);
  const hostRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [cover, setCover] = useState<WorkCover | null>(() => pptxCoverCache.get(cacheKey) ?? null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    return observeHtmlThumbVisibility(
      el,
      (v) => setVisible((prev) => (prev === v ? prev : v)),
      VIDEO_THUMB_OBSERVER_ROOT_MARGIN,
    );
  }, []);

  useEffect(() => {
    const cached = pptxCoverCache.get(cacheKey);
    if (cached !== undefined) { setCover(cached); return; }
    setCover(null);
    if (!visible || !latest) return;
    let alive = true;
    void worksApi
      .getWorkVersionCover(work.id, latest.version, hostId || undefined)
      .then((res) => {
        const usable = normalizePptxCover(res);
        pptxCoverCache.set(cacheKey, usable);
        if (alive) setCover(usable);
      })
      .catch(() => { /* Transient network error: do not cache null so re-entry retries. */ });
    return () => { alive = false; };
  }, [visible, latest, work.id, hostId, cacheKey]);

  if (cover && cover.kind === "pptx" && cover.title?.trim()) {
    return (
      <div ref={hostRef} className="work-slide-thumb" style={pickCoverColors(cover.bg)}>
        <b className="work-slide-thumb-title">{cover.title}</b>
        {cover.subtitle && <span className="work-slide-thumb-sub">{cover.subtitle}</span>}
        <WorkExtra slides={cover.slideCount} />
      </div>
    );
  }
  return <DocFallbackThumb work={work} hostRef={hostRef} />;
}

/** Thumbnail renderer shared by the Works Library and Recent Works section. */
export function WorkCardThumbnail({ work }: { work: Work }) {
  const latest = work.latest;
  const rawUrl = latest ? workVersionRawUrl(work.id, latest.version) : "";

  if (work.kind === "image" && rawUrl) {
    return <RelayImage src={rawUrl} alt={work.title} loading="lazy" className={(latest?.itemCount ?? 0) > 1 ? "work-gallery-cover" : ""} />;
  }

  if (work.kind === "html" && latest) {
    return <LazyHtmlThumb src={workHTMLPreviewUrl(work.id, latest.version)} title={work.title} />;
  }

  if (work.kind === "doc") {
    if (isPptxFile(latest?.fileName, latest?.mimeType) && latest) {
      return <LazyPptxCover key={`${work.id}:${latest.version}`} work={work} />;
    }
    return <DocFallbackThumb work={work} />;
  }

  const isVideo = latest?.mimeType.startsWith("video/");
  if (isVideo) {
    return <LazyVideoThumb key={`${work.id}:${latest?.version ?? 0}:${rawUrl}`} work={work} src={rawUrl} />;
  }
  return (
    <div className="work-media-thumb">
      <div className="work-media-waves" aria-hidden="true">
        {AUDIO_WAVE_HEIGHTS.map((h, i) => (
          <span
            key={i}
            className={i < 5 ? "is-accent" : ""}
            style={{ height: `${h}px` }}
          />
        ))}
      </div>
      <span
        style={{
          fontSize: "var(--text-sm)",
          color: "var(--ink-3)",
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
        }}
      >
        <Music size={12} />
        {formatWorkSize(latest?.sizeBytes ?? 0)}
      </span>
    </div>
  );
}

export function WorkExtra({ count, duration, slides }: { count?: number; duration?: string; slides?: number }) {
  const { L } = useI18n();
  if (duration) return <span className="work-video-badge"><Play size={10} fill="currentColor" aria-hidden />{duration}</span>;
  if (slides) return <small className="work-slide-thumb-count">{L(`${slides} 页`, `${slides} slides`)}</small>;
  return count && count > 1 ? <span className="work-ver-pill">{L(`${count} 张`, `${count} images`)}</span> : null;
}

interface WorkCardProps {
  work: Work;
  agent?: Agent;
  onClick: () => void;
  onQuoteWork?: (work: Work, version: WorkVersion) => void;
  onJumpToTopic?: (topicId: string) => void;
  onShareClick?: (anchor: HTMLElement) => void;
  shareOpen?: boolean;
}

/** Borderless editorial preview card with author-first footer and hover origin reveal. */
export function WorkCard({
  work,
  agent,
  onClick,
  onQuoteWork,
  onJumpToTopic,
  onShareClick,
  shareOpen,
}: WorkCardProps) {
  const { L, resolvedLocale } = useI18n();
  const secondaryLabel = workCardSecondaryLabel({
    agentName: agent?.name || work.agentName,
    projectName: work.projectName,
    kindLabel: getWorkKindLabel(work.kind, resolvedLocale),
  });
  const topicTitle = work.topicTitle?.trim();
  const hoverOrigin = workCardHoverOrigin({
    projectName: work.projectName,
    topicLabel: topicTitle ? L(`来自「${topicTitle}」`, `From “${topicTitle}”`) : undefined,
  });
  const showHoverOrigin = Boolean(hoverOrigin && hoverOrigin !== secondaryLabel);
  const canJumpTopic = Boolean(onJumpToTopic && work.topicId);
  const hasActions = canJumpTopic || Boolean(onShareClick);

  const cardEl = (
    <button
      type="button"
      className="work-card"
      onClick={onClick}
      onContextMenu={(e) => {
        openContextMenuFromEvent(
          e,
          buildWorkContextMenuItems({
            workId: work.id,
            title: work.title,
            slug: work.slug,
            version: work.latestVersion,
            topicId: work.topicId,
            sourcePath: work.latest?.sourcePath,
            sourceStatus: work.latest?.sourceStatus,
            locale: resolvedLocale,
            onOpen: onClick,
            onQuote:
              onQuoteWork && work.latest
                ? () => onQuoteWork(work, work.latest!)
                : undefined,
            onJumpToTopic,
          }),
          { ariaLabel: L("作品操作菜单", "Work actions") },
        );
      }}
    >
      <div className="work-card-thumb">
        <WorkCardThumbnail work={work} />
      </div>
      <div className="work-card-meta">
        <div className="work-card-title-row">
          <span className="work-card-title">{work.title}</span>
          <WorkExtra count={work.latest?.itemCount} />
          {work.latestVersion > 1 && (
            <span className="work-ver-inline">v{work.latestVersion}</span>
          )}
        </div>
        <div className="work-card-sub">
          <div className="work-card-origin">
            <AgentAvatar agent={agent} size={AVATAR_SIZE.compact} />
            <span className={showHoverOrigin ? "work-card-topic is-default-meta" : "work-card-topic"}>
              {secondaryLabel}
            </span>
            {showHoverOrigin && (
              <span className="work-card-topic is-hover-meta">{hoverOrigin}</span>
            )}
          </div>
          <span className="work-card-time">
            {formatRelativeWorkTime(work.updatedAt, resolvedLocale)}
          </span>
        </div>
      </div>
    </button>
  );

  if (!hasActions) return cardEl;
  return (
    <div className={`work-card-wrap${shareOpen ? " is-actions-open" : ""}`}>
      {cardEl}
      <div className="work-card-actions">
        {canJumpTopic && (
          <button
            type="button"
            className="work-card-act-btn"
            title={
              topicTitle
                ? L(`跳回话题「${topicTitle}」`, `Open topic “${topicTitle}”`)
                : L("跳回来源话题", "Open source topic")
            }
            aria-label={L(`跳回话题「${topicTitle || work.title}」`, `Open topic for “${work.title}”`)}
            onClick={(e) => {
              e.stopPropagation();
              if (work.topicId) onJumpToTopic?.(work.topicId);
            }}
          >
            <ChatBubbleIcon size={11.5} />
            <span>{L("话题", "Topic")}</span>
          </button>
        )}
        {onShareClick && (
          <button
            type="button"
            className={`work-card-act-btn is-icon-only${shareOpen ? " is-open" : ""}`}
            title={L("发给好友或猫猫群", "Share to friend or cat group")}
            aria-label={L(`分享作品「${work.title}」`, `Share “${work.title}”`)}
            aria-expanded={Boolean(shareOpen)}
            onClick={(e) => {
              e.stopPropagation();
              onShareClick(e.currentTarget);
            }}
          >
            <Send size={12} />
          </button>
        )}
      </div>
    </div>
  );
}
