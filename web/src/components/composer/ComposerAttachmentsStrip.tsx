import { FileText, Maximize2, X } from "lucide-react";
import type { DraftAttachment } from "../../lib/draftStore";
import { useI18n } from "../../lib/i18n";
import type { LightboxOpenRequest } from "../../lib/topicImages";
import { RelayImage } from "../../ui/RelayImage";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import { formatSizeShort } from "./composerUtils";

function ImageAttachmentThumb({
  att,
  attachments,
  onOpenLightbox,
  onRemove,
}: {
  att: DraftAttachment;
  attachments: DraftAttachment[];
  onOpenLightbox: (req: LightboxOpenRequest) => void;
  onRemove: (att: DraftAttachment) => void;
}) {
  const { L } = useI18n();
  return (
    <div
      className={`att-thumb${att.status === "error" ? " is-error" : ""}`}
      title={att.error ? `${att.name}：${att.error}` : `${att.name} (${formatSizeShort(att.size)})`}
    >
      {att.previewUrl ? (
        <button
          type="button"
          className="att-thumb-btn"
          onClick={() => {
            const imgItems = attachments
              .filter((a) => a.isImage && a.previewUrl)
              .map((a) => ({ src: a.previewUrl!, alt: a.name }));
            const idx = Math.max(0, imgItems.findIndex((it) => it.src === att.previewUrl));
            onOpenLightbox({
              src: att.previewUrl!,
              alt: att.name,
              items: imgItems,
              initialIndex: idx,
            });
          }}
        >
          <RelayImage src={att.previewUrl} alt={att.name} />
        </button>
      ) : (
        <div className="att-thumb-fallback">IMG</div>
      )}
      {att.status === "uploading" && (
        <span className="att-thumb-busy">
          <WorkingIndicator tone="inherit" size={14} />
        </span>
      )}
      <button
        type="button"
        className="att-remove-btn"
        title={L("移除图片", "Remove image")}
        onClick={() => onRemove(att)}
      >
        <X size={11} />
      </button>
    </div>
  );
}

function FileAttachmentChip({
  att,
  onRemove,
  onExpandPasted,
}: {
  att: DraftAttachment;
  onRemove: (att: DraftAttachment) => void;
  onExpandPasted: (att: DraftAttachment) => void;
}) {
  const { L } = useI18n();
  return (
    <div
      className={`att-chip${att.status === "error" ? " is-error" : ""}`}
      title={att.error ? `${att.name}: ${att.error}` : `${att.name} (${formatSizeShort(att.size)})`}
    >
      {att.status === "uploading" ? (
        <WorkingIndicator tone="inherit" size={13} className="att-chip-ico" />
      ) : (
        <FileText size={13} className="att-chip-ico" />
      )}
      <span className="att-chip-name">{att.name}</span>
      <span className="att-chip-meta">
        {att.error
          ? att.error
          : att.lines && att.lines > 0
            ? L(`${att.lines} 行`, `${att.lines} lines`)
            : formatSizeShort(att.size)}
      </span>
      {att.pastedText && (
        <button
          type="button"
          className="att-chip-act"
          title={L("展开为正文", "Expand to text")}
          onClick={() => onExpandPasted(att)}
        >
          <Maximize2 size={11} />
        </button>
      )}
      <button
        type="button"
        className="att-chip-act"
        title={L("移除附件", "Remove attachment")}
        onClick={() => onRemove(att)}
      >
        <X size={11} />
      </button>
    </div>
  );
}

export function ComposerAttachmentsStrip({
  attachments,
  onOpenLightbox,
  onRemove,
  onExpandPasted,
}: {
  attachments: DraftAttachment[];
  onOpenLightbox: (req: LightboxOpenRequest) => void;
  onRemove: (att: DraftAttachment) => void;
  onExpandPasted: (att: DraftAttachment) => void;
}) {
  if (attachments.length === 0) return null;

  return (
    <div className="composer-attachments">
      {attachments.map((att) =>
        att.isImage ? (
          <ImageAttachmentThumb
            key={att.localId}
            att={att}
            attachments={attachments}
            onOpenLightbox={onOpenLightbox}
            onRemove={onRemove}
          />
        ) : (
          <FileAttachmentChip
            key={att.localId}
            att={att}
            onRemove={onRemove}
            onExpandPasted={onExpandPasted}
          />
        ),
      )}
    </div>
  );
}
