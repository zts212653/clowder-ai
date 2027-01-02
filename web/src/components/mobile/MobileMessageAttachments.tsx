import { FileText, Film, Heart } from "lucide-react";
import { useState } from "react";
import { parseGroupFileAttachmentUrl, stickersApi, type Attachment } from "../../lib/api";
import { classifyFileRefMediaKind } from "../../lib/fileRef";
import { useI18n } from "../../lib/i18n";
import { toast } from "../../lib/toast";
import { RelayImage } from "../../ui/RelayImage";
import "./MobileMessageAttachments.css";

export function formatAttSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function MobileMessageAttachments({
  attachments,
  onOpenLightbox,
  onOpenFile,
  onCopyText,
}: {
  attachments: readonly Attachment[];
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onOpenFile: (path: string) => void;
  onCopyText: (text: string) => void;
}) {
  const { L } = useI18n();
  const [savedIds, setSavedIds] = useState<Record<string, boolean>>({});
  const imageAtts: Attachment[] = [];
  const fileAtts: Attachment[] = [];
  for (const att of attachments) {
    if (att.isImage && att.url) imageAtts.push(att);
    else fileAtts.push(att);
  }

  const handleSaveSticker = async (a: Attachment) => {
    if (!a.url) return;
    try {
      const res = await stickersApi.saveStickerFromAttachment(a.url, a.name);
      setSavedIds((prev) => ({ ...prev, [a.id]: true }));
      toast.success(
        res.duplicate
          ? L("该表情已经在收藏里了", "Already in your favorite stickers")
          : L("已添加到收藏表情", "Added to favorite stickers"),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : L("收藏表情失败", "Failed to save sticker"));
    }
  };

  return (
    <>
      {imageAtts.length > 0 && (
        <div className={`m-user-att-imgs${imageAtts.length === 1 ? " is-single" : ""}`}>
          {imageAtts.map((a) => {
            const isSticker = Boolean(a.isSticker);
            const isSaved = Boolean(savedIds[a.id]);
            return (
              <div key={a.id} className={`m-user-att-img-wrap${isSticker ? " is-sticker" : ""}`}>
                <button
                  type="button"
                  className={`m-user-att-img-btn${isSticker ? " is-sticker" : ""}`}
                  onClick={() => { if (a.url) onOpenLightbox({ src: a.url, alt: a.name, fileRef: a.path }); }}
                >
                  <RelayImage
                    src={a.url}
                    alt={a.name}
                    className={`m-user-att-img${isSticker ? " is-sticker" : ""}`}
                  />
                </button>
                {isSticker && (
                  <button
                    type="button"
                    className={`m-sticker-fav-btn${isSaved ? " is-saved" : ""}`}
                    aria-label={isSaved ? L("已收藏表情", "Saved") : L("添加到收藏表情", "Save sticker")}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleSaveSticker(a);
                    }}
                  >
                    <Heart size={12} fill={isSaved ? "currentColor" : "none"} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
      {fileAtts.length > 0 && (
        <div className="m-user-att-files">
          {fileAtts.map((a) => {
            // Always route group attachments through the sandboxed group preview endpoint first
            // even when auto-downloaded on host (a.path present).
            const openTarget = (parseGroupFileAttachmentUrl(a.url) ? a.url : "") || a.path || "";
            return (
              <button
                key={a.id}
                type="button"
                className="m-user-att-chip"
                onClick={() => (openTarget ? onOpenFile(openTarget) : onCopyText(a.name))}
              >
                {a.mimeType?.startsWith("video/") || classifyFileRefMediaKind(a.name) === "video" ? (
                  <Film size={12.5} />
                ) : (
                  <FileText size={12.5} />
                )}
                <span className="m-user-att-chip-name">{a.name}</span>
                <span className="m-user-att-chip-meta">
                  {a.lines && a.lines > 0
                    ? L(`${a.lines} 行`, `${a.lines} ${a.lines === 1 ? "line" : "lines"}`)
                    : formatAttSize(a.size)}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}
