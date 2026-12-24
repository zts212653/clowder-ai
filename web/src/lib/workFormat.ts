import type { Locale, WorkKind } from "./api.ts";
import { tr } from "./i18n.ts";
import { VIEW_CACHE_KEYS } from "./viewCache.ts";

export function getWorkKindLabel(kind: WorkKind, locale?: Locale): string {
  switch (kind) {
    case "html":
      return tr("交互页", "Interactive", locale);
    case "image":
      return tr("图片", "Image", locale);
    case "doc":
      return tr("文档", "Document", locale);
    case "media":
      return tr("音视频", "Media", locale);
    default:
      return kind;
  }
}

export function formatWorkSize(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatRelativeWorkTime(iso: string, locale?: Locale): string {
  if (!iso) return "";
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (diffSec < 60) return tr("刚刚", "Just now", locale);
  if (diffSec < 3600) {
    const mins = Math.floor(diffSec / 60);
    return tr(`${mins} 分钟前`, `${mins}m ago`, locale);
  }
  if (diffSec < 86400) {
    const hrs = Math.floor(diffSec / 3600);
    return tr(`${hrs} 小时前`, `${hrs}h ago`, locale);
  }
  const days = Math.floor(diffSec / 86400);
  if (days < 7) return tr(`${days} 天前`, `${days}d ago`, locale);
  const d = new Date(t);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function workDetailCacheKey(workId: string, hostId?: string): string {
  return `${VIEW_CACHE_KEYS.workDetailPrefix}${hostId ? hostId + ":" : ""}${workId}`;
}

export function workTextCacheKey(workId: string, version: number, hostId?: string): string {
  return `${VIEW_CACHE_KEYS.workTextPrefix}${hostId ? hostId + ":" : ""}${workId}:v${version}`;
}
