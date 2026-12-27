import { FileText, Film } from "lucide-react";
import { parseGroupFileAttachmentUrl, type Attachment } from "../../lib/api";
import { classifyFileRefMediaKind } from "../../lib/fileRef";
import { useI18n } from "../../lib/i18n";
import { RelayImage } from "../../ui/RelayImage";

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
  const imageAtts: Attachment[] = [];
  const fileAtts: Attachment[] = [];
  for (const att of attachments) {
    if (att.isImage && att.url) imageAtts.push(att);
    else fileAtts.push(att);
  }
  return (
    <>
      {imageAtts.length > 0 && (
        <div className={`m-user-att-imgs${imageAtts.length === 1 ? " is-single" : ""}`}>
          {imageAtts.map((a) => (
            <button
              key={a.id}
              type="button"
              className="m-user-att-img-btn"
              onClick={() => { if (a.url) onOpenLightbox({ src: a.url, alt: a.name, fileRef: a.path }); }}
            >
              <RelayImage src={a.url} alt={a.name} className="m-user-att-img" />
            </button>
          ))}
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
