import {
  ArrowUpRight, FileCode2, FileImage, FileSpreadsheet, FileText, Film, Music, Palette, Presentation,
} from "lucide-react";
import type { Locale, Work, WorkCardRef } from "../lib/api";
import { openContextMenuFromEvent } from "../lib/contextMenu";
import { getActiveLocale, tr, useI18n } from "../lib/i18n";
import { isThemePackageFileName } from "../lib/themeTryOn";
import { buildWorkContextMenuItems } from "../lib/works";
import "./MessageWorkCard.css";

export type OpenWork = (workId: string, version?: number, ref?: WorkCardRef, approvalId?: string) => void;

interface MessageWorkCardProps {
  workRef: WorkCardRef;
  work?: Work;
  publisherName?: string;
  onOpenWork: OpenWork;
}

export function workFormat({ fileName = "", kind, itemCount }: WorkCardRef, locale: Locale) {
  if (isThemePackageFileName(fileName)) return [tr("主题", "Theme", locale), Palette, "blue"] as const;
  const ext = fileName.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "doc": case "docx": return ["Word", FileText, "blue"] as const;
    case "ppt": case "pptx": return ["PPT", Presentation, "amber"] as const;
    case "xls": case "xlsx": case "csv": return ["Excel", FileSpreadsheet, "green"] as const;
    case "pdf": return ["PDF", FileText, "danger"] as const;
    case "html": case "htm": return ["HTML", FileCode2, "blue"] as const;
  }
  if (kind === "image") return [tr("图片", "Image", locale) + (itemCount && itemCount > 1 ? tr(` · ${itemCount} 张`, ` · ${itemCount} images`, locale) : ""), FileImage, "green"] as const;
  if (kind === "media") return /\.(mp4|webm|mov|avi|mkv|m4v)$/i.test(fileName)
    ? [tr("视频", "Video", locale), Film, "amber"] as const : [tr("音频", "Audio", locale), Music, "blue"] as const;
  return [tr("文档", "Document", locale), FileText, "blue"] as const;
}

export function MessageWorkCardButton({
  workRef,
  work,
  publisherName,
  onOpenWork,
  resolvedLocale = getActiveLocale(),
}: MessageWorkCardProps & { resolvedLocale?: Locale }) {
  const [format, Icon, tone] = workFormat(workRef, resolvedLocale);
  const title = work?.title || workRef.title || workRef.fileName;
  const detail = workRef.note || publisherName || (workRef.fileName !== title ? workRef.fileName : "");
  return (
    <button
      type="button"
      className="msg-work-card"
      title={tr(
        `打开「${title}」 v${workRef.version}${detail ? " · " + detail : ""}`,
        `Open “${title}” v${workRef.version}${detail ? " · " + detail : ""}`,
        resolvedLocale,
      )}
      onClick={() => onOpenWork(workRef.workId, workRef.version, workRef)}
      onContextMenu={(e) => {
        openContextMenuFromEvent(
          e,
          buildWorkContextMenuItems({
            title,
            slug: work?.slug,
            version: workRef.version,
            locale: resolvedLocale,
            onOpen: () => onOpenWork(workRef.workId, workRef.version, workRef),
          }),
          { ariaLabel: tr("作品操作菜单", "Work actions", resolvedLocale) },
        );
      }}
    >
      <span className="msg-work-icon" style={{ color: `var(--${tone})` }}>
        <Icon size={19} strokeWidth={1.8} aria-hidden />
      </span>
      <span className="msg-work-info">
        <span className="msg-work-title">{title}</span>
        <span className="msg-work-meta">
          {format} · v{workRef.version}{detail && <span> · {detail}</span>}
        </span>
      </span>
      <ArrowUpRight size={15} aria-hidden />
    </button>
  );
}

export function MessageWorkCard(props: MessageWorkCardProps) {
  const { resolvedLocale } = useI18n();
  return <MessageWorkCardButton {...props} resolvedLocale={resolvedLocale} />;
}
