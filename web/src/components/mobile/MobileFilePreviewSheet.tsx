import { Copy, FileCode2, X } from "lucide-react";
import { useMemo, useState } from "react";
import type { TopicFilePreview } from "../../lib/api";
import { REMOTE_TUNNEL_MAX_VIDEO_BYTES } from "../../lib/fileRef";
import { writeTextToClipboard } from "../../lib/messageCopy";
import { relayClient } from "../../lib/relayClient";
import type { LightboxOpenRequest } from "../../lib/topicImages";
import { VideoPreviewPlayer } from "../VideoPreviewPlayer";
import { MobileBottomSheet } from "./MobileBottomSheet";
import { RelayImage, useRelayMediaUrl } from "../../ui/RelayImage";

export interface MobileFilePreviewSheetProps {
  open: boolean;
  filePreviewRef: string;
  filePreviewData: TopicFilePreview | null;
  filePreviewLoading: boolean;
  filePreviewError: string;
  L: (zh: string, en: string) => string;
  onClose: () => void;
  onOpenLightbox: (req: LightboxOpenRequest) => void;
  showToast: (msg: string) => void;
}

export function MobileFilePreviewSheet({
  open,
  filePreviewRef,
  filePreviewData,
  filePreviewLoading,
  filePreviewError,
  L,
  onClose,
  onOpenLightbox,
  showToast,
}: MobileFilePreviewSheetProps) {
  const [videoRetry, setVideoRetry] = useState(0);
  const filePreviewLines = useMemo(() => {
    if (!filePreviewData?.content) return [];
    return filePreviewData.content.split(/\r?\n/);
  }, [filePreviewData?.content]);
  const isVideoPreview = filePreviewData?.previewKind === "video" && Boolean(filePreviewData.rawUrl);
  const remoteVideoBlocked = Boolean(
    isVideoPreview && relayClient.isRemoteMode() && filePreviewData.size > REMOTE_TUNNEL_MAX_VIDEO_BYTES,
  );
  const { resolvedUrl: videoSrc, failed: videoFailed } = useRelayMediaUrl(
    isVideoPreview && !remoteVideoBlocked ? filePreviewData?.rawUrl : null,
    undefined,
    videoRetry,
  );

  return (
    <MobileBottomSheet
      open={open}
      onClose={onClose}
      initialExpanded
      ariaLabel={L("文件预览", "File Preview")}
      header={
        <>
          <div className="m-file-head-title">
            <FileCode2 size={14} />
            <h3>{filePreviewData?.name || filePreviewRef || L("文件预览", "File Preview")}</h3>
          </div>
          <div className="m-bs-head-right">
            {filePreviewRef && (
              <button
                type="button"
                className="btn subtle btn-sm"
                onClick={() => {
                  void writeTextToClipboard(filePreviewRef).then((ok) =>
                    showToast(ok ? L("已复制路径", "Path copied") : L("复制失败", "Copy failed")),
                  );
                }}
              >
                <Copy size={12} />
                <span>{L("路径", "Path")}</span>
              </button>
            )}
            <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
              <X size={16} />
            </button>
          </div>
        </>
      }
    >
      {filePreviewData?.relPath && <div className="m-file-path-bar">{filePreviewData.relPath}</div>}
      {filePreviewLoading ? (
        <div className="m-bs-empty">{L("正在读取文件…", "Loading file…")}</div>
      ) : filePreviewError ? (
        <div className="msg-error">{filePreviewError}</div>
      ) : filePreviewData?.isImage && filePreviewData.rawUrl ? (
        <div className="m-file-img-wrap">
          <RelayImage
            src={filePreviewData.rawUrl}
            alt={filePreviewData.name}
            className="m-file-img"
            onClick={() =>
              onOpenLightbox({
                src: filePreviewData.rawUrl!,
                alt: filePreviewData.name,
                fileRef: filePreviewData.path,
              })
            }
          />
        </div>
      ) : isVideoPreview ? (
        videoFailed ? (
          <div className="m-bs-empty">{L("视频加载失败，请稍后重试。", "Failed to load video. Please try again.")}</div>
        ) : (
          <VideoPreviewPlayer
            src={videoSrc}
            title={filePreviewData.name}
            sizeBytes={filePreviewData.size}
            remoteBlocked={remoteVideoBlocked}
            variant="viewer"
            onRetry={() => setVideoRetry((n) => n + 1)}
          />
        )
      ) : filePreviewData?.isBinary ? (
        <div className="m-bs-empty">
          {L("二进制文件暂不支持文本预览", "Binary file cannot be previewed as text")}
        </div>
      ) : filePreviewLines.length > 0 ? (
        <div className="m-file-code-card">
          <pre className="m-file-code">
            {filePreviewLines.map((line, i) => {
              const lineNo = (filePreviewData?.startLine ?? 1) + i;
              const highlighted = Boolean(
                filePreviewData?.focusStart &&
                  lineNo >= filePreviewData.focusStart &&
                  lineNo <= (filePreviewData.focusEnd ?? filePreviewData.focusStart),
              );
              return (
                <div key={lineNo} className={`m-file-line${highlighted ? " is-focus" : ""}`}>
                  <span className="m-file-ln">{lineNo}</span>
                  <span className="m-file-code-txt">{line || " "}</span>
                </div>
              );
            })}
          </pre>
        </div>
      ) : (
        <div className="m-bs-empty">{L("文件内容为空", "File is empty")}</div>
      )}
    </MobileBottomSheet>
  );
}
