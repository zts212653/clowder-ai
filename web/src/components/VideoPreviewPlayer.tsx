import { AlertCircle, Copy, Download, ExternalLink, Film, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { REMOTE_TUNNEL_MAX_VIDEO_BYTES } from "../lib/fileRef";
import { useI18n } from "../lib/i18n";
import { relayClient } from "../lib/relayClient";
import "./VideoPreviewPlayer.css";

type VideoPhase = "loading" | "ready" | "buffering" | "seeking" | "error";

interface VideoErrorState {
  title: string;
  subtitle: string;
}

export interface VideoPreviewPlayerProps {
  src: string;
  title: string;
  sizeBytes?: number;
  downloadHref?: string;
  onOpenInDefaultApp?: () => void;
  onCopyPath?: () => void;
  variant?: "viewer" | "work";
  remoteBlocked?: boolean;
  onRetry?: () => void;
}

function buildActionHint(
  caps: { hasOpenInDefaultApp: boolean; hasDownload: boolean },
  L: ReturnType<typeof useI18n>["L"],
): { zh: string; en: string } {
  if (caps.hasOpenInDefaultApp && caps.hasDownload) {
    return {
      zh: "你可以重试，或下载 / 用默认应用打开。",
      en: "Retry, download, or open it in your default app.",
    };
  }
  if (caps.hasOpenInDefaultApp) {
    return {
      zh: "你可以重试，或用默认应用打开。",
      en: "Retry or open it in your default app.",
    };
  }
  if (caps.hasDownload) {
    return {
      zh: "你可以重试，或下载后本地查看。",
      en: "Retry or download it to view locally.",
    };
  }
  void L;
  return {
    zh: "你可以点击重试重新加载。",
    en: "Click Retry to try loading again.",
  };
}

function describeMediaError(
  code: number | undefined,
  caps: { hasOpenInDefaultApp: boolean; hasDownload: boolean },
  L: ReturnType<typeof useI18n>["L"],
): VideoErrorState {
  const hint = buildActionHint(caps, L);
  switch (code) {
    case 1:
      return {
        title: L("视频加载已中断", "Video loading aborted"),
        subtitle: L(
          "播放请求在完成前被取消，你可以重试加载。",
          "The request was aborted before finishing. Try again to reload.",
        ),
      };
    case 2:
      return {
        title: L("视频加载失败", "Failed to load video"),
        subtitle: L(
          `读取视频流时发生网络或连接错误，${hint.zh}`,
          `A network error interrupted video loading. ${hint.en}`,
        ),
      };
    case 3:
      return {
        title: L("视频解码失败", "Failed to decode video"),
        subtitle: L(
          `文件可能已损坏，或当前播放器不支持该视频编码。${hint.zh}`,
          `The file may be damaged or its codec may not be supported here. ${hint.en}`,
        ),
      };
    case 4:
    default:
      // HTTP 4xx/5xx (such as 413) also surface as MEDIA_ERR_SRC_NOT_SUPPORTED (code 4),
      // so do not assume every code 4 error is an unsupported codec like HEVC.
      return {
        title: L("暂时无法播放该视频", "Unable to play this video"),
        subtitle: L(
          `视频请求失败或当前环境不支持该编码，${hint.zh}`,
          `The video request failed or the format is not supported here. ${hint.en}`,
        ),
      };
  }
}

function releaseMediaElement(el: HTMLVideoElement | null) {
  if (!el) return;
  try {
    el.pause();
    el.removeAttribute("src");
    el.load();
  } catch {
    // ignore teardown errors from detached media elements
  }
}

export function VideoPreviewPlayer({
  src,
  title,
  sizeBytes,
  downloadHref,
  onOpenInDefaultApp,
  onCopyPath,
  variant = "viewer",
  remoteBlocked,
  onRetry,
}: VideoPreviewPlayerProps) {
  const { L } = useI18n();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<VideoPhase>("loading");
  const [errorState, setErrorState] = useState<VideoErrorState | null>(null);

  const isRemoteBlocked = Boolean(
    remoteBlocked ||
      (relayClient.isRemoteMode() &&
        typeof sizeBytes === "number" &&
        sizeBytes > REMOTE_TUNNEL_MAX_VIDEO_BYTES),
  );

  const effectiveSrc = useMemo(() => {
    if (!src || isRemoteBlocked) return "";
    // Do not append cache-busting query params to blob: URLs; rely on onRetry to re-issue them.
    if (attempt === 0 || src.startsWith("blob:")) return src;
    const sep = src.includes("?") ? "&" : "?";
    return `${src}${sep}_r=${attempt}`;
  }, [src, isRemoteBlocked, attempt]);

  useEffect(() => {
    setPhase("loading");
    setErrorState(null);
    const el = videoRef.current;
    // Restore src after React.StrictMode simulated unmount/remount cleanup.
    if (el && effectiveSrc && el.getAttribute("src") !== effectiveSrc) {
      el.setAttribute("src", effectiveSrc);
      el.load();
    }
    return () => {
      releaseMediaElement(el);
    };
  }, [effectiveSrc]);

  const handleRetry = () => {
    setErrorState(null);
    setPhase("loading");
    setAttempt((n) => n + 1);
    onRetry?.();
  };

  if (isRemoteBlocked) {
    return (
      <div className="center-viewer-fallback video-preview-fallback" role="status">
        <Film size={28} className="center-viewer-fallback-ico" />
        <div className="center-viewer-fallback-title">
          {L("暂不支持远程预览大视频", "Large video preview unavailable remotely")}
        </div>
        <div className="center-viewer-fallback-sub">
          {L(
            "当前远程连接暂不支持预览大视频，请在本机打开。",
            "This remote connection cannot preview large videos right now. Open it on the host machine.",
          )}
        </div>
        {(onOpenInDefaultApp || onCopyPath) && (
          <div className="center-viewer-fallback-actions">
            {onOpenInDefaultApp && (
              <button
                type="button"
                className="center-viewer-action-pill is-primary"
                onClick={onOpenInDefaultApp}
              >
                <ExternalLink size={13.5} />
                <span>{L("用默认应用打开", "Open in default app")}</span>
              </button>
            )}
            {onCopyPath && (
              <button type="button" className="center-viewer-action-pill" onClick={onCopyPath}>
                <Copy size={13.5} />
                <span>{L("复制路径", "Copy path")}</span>
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  if (phase === "error" && errorState) {
    return (
      <div className="center-viewer-fallback video-preview-fallback" role="alert">
        <AlertCircle size={28} className="center-viewer-fallback-ico" />
        <div className="center-viewer-fallback-title">{errorState.title}</div>
        <div className="center-viewer-fallback-sub">{errorState.subtitle}</div>
        <div className="center-viewer-fallback-actions video-preview-actions">
          <button
            type="button"
            className="center-viewer-action-pill is-primary"
            onClick={handleRetry}
          >
            <RotateCcw size={13.5} />
            <span>{L("重试", "Retry")}</span>
          </button>
          {onOpenInDefaultApp && (
            <button
              type="button"
              className="center-viewer-action-pill"
              onClick={onOpenInDefaultApp}
            >
              <ExternalLink size={13.5} />
              <span>{L("用默认应用打开", "Open in default app")}</span>
            </button>
          )}
          {downloadHref && (
            <a
              href={downloadHref}
              download={title}
              className={variant === "work" ? "work-act-btn" : "center-viewer-action-pill"}
            >
              <Download size={13.5} />
              <span>{L("下载", "Download")}</span>
            </a>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className={`video-preview-stage is-${variant}`}>
      <video
        ref={videoRef}
        key={effectiveSrc}
        src={effectiveSrc}
        controls
        preload="metadata"
        playsInline
        aria-label={title}
        className="video-preview-el"
        onLoadStart={() => {
          setErrorState(null);
          setPhase("loading");
        }}
        onLoadedData={() => setPhase("ready")}
        onCanPlay={() => setPhase("ready")}
        onPlaying={() => setPhase("ready")}
        onSeeked={() => setPhase("ready")}
        onWaiting={() => setPhase((prev) => (prev === "error" ? prev : "buffering"))}
        onSeeking={() => setPhase((prev) => (prev === "error" ? prev : "seeking"))}
        onError={(e) => {
          const code = e.currentTarget.error?.code;
          releaseMediaElement(e.currentTarget);
          setErrorState(
            describeMediaError(
              code,
              {
                hasOpenInDefaultApp: Boolean(onOpenInDefaultApp),
                hasDownload: Boolean(downloadHref),
              },
              L,
            ),
          );
          setPhase("error");
        }}
      />
      {phase === "loading" && (
        <div className="video-preview-status" role="status">
          {L("正在加载视频…", "Loading video…")}
        </div>
      )}
      {(phase === "buffering" || phase === "seeking") && (
        <div className="video-preview-badge" role="status">
          {phase === "seeking"
            ? L("正在定位…", "Seeking…")
            : L("正在缓冲…", "Buffering…")}
        </div>
      )}
    </div>
  );
}
