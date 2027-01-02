import { Maximize2, X } from "lucide-react";
import { useState } from "react";
import type { DraftAttachment } from "../../lib/draftStore";
import { useI18n } from "../../lib/i18n";
import { formatFileExtLabel } from "../../lib/localFileBlocks";
import type { LightboxOpenRequest } from "../../lib/topicImages";
import { FileTypeBadge } from "../../ui/FileTypeIcon";
import { RelayImage } from "../../ui/RelayImage";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import { formatSizeShort } from "./composerUtils";
import "./ComposerAttachmentsStrip.css";

function ImageAttachmentThumb({
  att,
  attachments,
  onOpenLightbox,
  onRemove,
  onLoadFailed,
}: {
  att: DraftAttachment;
  attachments: DraftAttachment[];
  onOpenLightbox: (req: LightboxOpenRequest) => void;
  onRemove: (att: DraftAttachment) => void;
  onLoadFailed: (localId: string) => void;
}) {
  const { L } = useI18n();
  const sizeLabel = att.size > 0 ? ` (${formatSizeShort(att.size)})` : "";
  return (
    <div
      className={`att-thumb${att.status === "error" ? " is-error" : ""}`}
      title={att.error ? `${att.name}：${att.error}` : `${att.name}${sizeLabel}`}
    >
      <button
        type="button"
        className="att-thumb-btn"
        onClick={() => {
          const imgItems = attachments
            .filter((a) => a.isImage && a.previewUrl)
            .map((a) => ({ src: a.previewUrl!, alt: a.name, fileRef: a.localPath?.path }));
          const idx = Math.max(0, imgItems.findIndex((it) => it.src === att.previewUrl));
          onOpenLightbox({
            src: att.previewUrl!,
            alt: att.name,
            fileRef: att.localPath?.path,
            items: imgItems,
            initialIndex: idx,
          });
        }}
      >
        <RelayImage src={att.previewUrl} alt={att.name} onError={() => onLoadFailed(att.localId)} />
      </button>
      {att.status === "uploading" && (
        <span className="att-thumb-busy">
          <WorkingIndicator tone="inherit" size={14} />
        </span>
      )}
      <button
        type="button"
        className="att-remove-btn"
        title={L("移除图片", "Remove image")}
        aria-label={L("移除图片", "Remove image")}
        onClick={() => onRemove(att)}
      >
        <X size={11} />
      </button>
    </div>
  );
}

function FileAttachmentCard({
  att,
  onOpenFile,
  onRemove,
  onExpandPasted,
}: {
  att: DraftAttachment;
  onOpenFile?: (fileRef: string) => void;
  onRemove: (att: DraftAttachment) => void;
  onExpandPasted: (att: DraftAttachment) => void;
}) {
  const { L } = useI18n();
  const isDir = Boolean(att.localPath?.isDir);
  const extLabel = formatFileExtLabel(att.name, isDir);
  const metaParts: string[] = [];
  if (att.error) {
    metaParts.push(att.error);
  } else {
    metaParts.push(extLabel);
    if (att.lines && att.lines > 0) {
      metaParts.push(L(`${att.lines} 行`, `${att.lines} lines`));
    } else if (att.size > 0) {
      metaParts.push(formatSizeShort(att.size));
    }
    if (att.localPath) {
      metaParts.push(L("本机", "Local"));
    }
  }
  const metaText = metaParts.join(" · ");
  const fullTip = att.error
    ? `${att.name}: ${att.error}`
    : att.localPath
      ? `${att.localPath.path}${att.size > 0 ? ` (${formatSizeShort(att.size)})` : ""}`
      : `${att.name}${att.size > 0 ? ` (${formatSizeShort(att.size)})` : ""}`;
  const canOpen = Boolean(att.localPath?.path && onOpenFile);

  return (
    <div
      className={`att-card${att.status === "error" ? " is-error" : ""}${canOpen ? " is-clickable" : ""}`}
      title={fullTip}
    >
      {canOpen ? (
        <button
          type="button"
          className="att-card-main"
          onClick={() => onOpenFile?.(att.localPath!.path)}
        >
          <FileTypeBadge name={att.name} isDir={isDir} size="sm" loading={att.status === "uploading"} />
          <span className="att-card-info">
            <span className="att-card-name">{att.name}</span>
            <span className="att-card-meta">{metaText}</span>
          </span>
        </button>
      ) : (
        <div className="att-card-main">
          <FileTypeBadge name={att.name} isDir={isDir} size="sm" loading={att.status === "uploading"} />
          <span className="att-card-info">
            <span className="att-card-name">{att.name}</span>
            <span className="att-card-meta">{metaText}</span>
          </span>
        </div>
      )}
      <div className="att-card-acts">
        {att.pastedText && (
          <button
            type="button"
            className="att-card-act"
            title={L("展开为正文", "Expand to text")}
            aria-label={L("展开为正文", "Expand to text")}
            onClick={() => onExpandPasted(att)}
          >
            <Maximize2 size={11.5} />
          </button>
        )}
        <button
          type="button"
          className="att-card-act"
          title={L("移除文件", "Remove file")}
          aria-label={L("移除文件", "Remove file")}
          onClick={() => onRemove(att)}
        >
          <X size={12} />
        </button>
      </div>
    </div>
  );
}

export function ComposerAttachmentsStrip({
  attachments,
  onOpenFile,
  onOpenLightbox,
  onRemove,
  onExpandPasted,
}: {
  attachments: DraftAttachment[];
  onOpenFile?: (fileRef: string) => void;
  onOpenLightbox: (req: LightboxOpenRequest) => void;
  onRemove: (att: DraftAttachment) => void;
  onExpandPasted: (att: DraftAttachment) => void;
}) {
  const [failedThumbIds, setFailedThumbIds] = useState<Record<string, true>>({});
  if (attachments.length === 0) return null;

  const markThumbFailed = (localId: string) => {
    setFailedThumbIds((prev) => (prev[localId] ? prev : { ...prev, [localId]: true }));
  };

  return (
    <div className="composer-attachments">
      {attachments.map((att) =>
        att.isImage && att.previewUrl && !failedThumbIds[att.localId] ? (
          <ImageAttachmentThumb
            key={att.localId}
            att={att}
            attachments={attachments}
            onOpenLightbox={onOpenLightbox}
            onRemove={onRemove}
            onLoadFailed={markThumbFailed}
          />
        ) : (
          <FileAttachmentCard
            key={att.localId}
            att={att}
            onOpenFile={onOpenFile}
            onRemove={onRemove}
            onExpandPasted={onExpandPasted}
          />
        ),
      )}
    </div>
  );
}
