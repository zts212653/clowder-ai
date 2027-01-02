import { Download, Eye, Palette } from "lucide-react";
import type { ReactNode } from "react";
import { useThemeSourcePreview } from "../lib/useThemeSourcePreview";
import { downloadFileFromHref } from "../lib/desktopDownload";
import { useI18n } from "../lib/i18n";
import { relayClient } from "../lib/relayClient";
import "./ThemeAttachmentCard.css";

interface ThemeAttachmentCardProps {
  sourceUrl: string;
  fileName: string;
  downloadHref?: string;
  sizeLabel: string;
  fallback: ReactNode;
}

export function ThemeAttachmentCard({
  sourceUrl,
  fileName,
  downloadHref,
  sizeLabel,
  fallback,
}: ThemeAttachmentCardProps) {
  const { L } = useI18n();
  const { preview, failed, isTrying, starting, handleTryOn } = useThemeSourcePreview(
    sourceUrl,
    "attachment",
  );

  // Invalid or still-verifying packages seamlessly fall back to the normal file card.
  if (failed || !preview) {
    return <>{fallback}</>;
  }

  const light = preview.swatches?.light;
  const dark = preview.swatches?.dark;
  const dots = [light?.shell, light?.paper, light?.blue, dark?.paper, dark?.blue].filter(Boolean) as string[];

  return (
    <div className="theme-att-card">
      <span className="theme-att-icon" aria-hidden="true">
        <Palette size={16} strokeWidth={1.75} />
      </span>
      <span className="theme-att-info">
        <span className="theme-att-title">{preview.manifest.name}</span>
        <span className="theme-att-meta">
          <span>{L("主题包", "Theme")}</span>
          <span>v{preview.manifest.version}</span>
          {preview.manifest.author && <span>{preview.manifest.author}</span>}
          <span>{sizeLabel}</span>
        </span>
      </span>
      {dots.length > 0 && (
        <span className="theme-att-dots" aria-hidden="true">
          {dots.slice(0, 4).map((c, idx) => (
            <span key={idx} className="theme-att-dot" style={{ background: c }} />
          ))}
        </span>
      )}
      <button
        type="button"
        className={isTrying ? "btn btn-sm" : "btn btn-sm primary"}
        disabled={starting}
        onClick={() => void handleTryOn()}
      >
        <Eye size={12} strokeWidth={1.75} aria-hidden="true" />
        <span>{isTrying ? L("还原", "Restore") : L("试穿", "Try on")}</span>
      </button>
      {downloadHref && (
        <a
          href={downloadHref}
          download={fileName}
          className="icon-btn theme-att-dl"
          title={L("下载主题包", "Download theme package")}
          aria-label={L("下载主题包", "Download theme package")}
          onClick={(e) => {
            if (relayClient.isRemoteMode() && downloadHref.startsWith("/api/v1/")) {
              e.preventDefault();
              void downloadFileFromHref(downloadHref, fileName);
            }
          }}
        >
          <Download size={14} strokeWidth={1.75} />
        </a>
      )}
    </div>
  );
}
