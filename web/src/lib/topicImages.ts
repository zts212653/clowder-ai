import { topicFileRawUrl, type Message } from "./api.ts";
import { isSafeDataImageUrl, parseLocalFileRef, resolveRelativeFileRef } from "./fileRef.ts";
import { tr } from "./i18n.ts";
import { extractStandaloneLocalFileRefs } from "./localFileBlocks.ts";

export interface LightboxImageItem {
  src: string;
  alt?: string;
  fileRef?: string;
}

export interface LightboxOpenRequest extends LightboxImageItem {
  items?: LightboxImageItem[];
  initialIndex?: number;
}

const SKIP_RESIZE_EXT_RE = /\.(?:svg|svgz|gif)(?:[?#&]|$)/i;

/**
 * Appends an optional `?w=<maxWidth>` preview width hint to local Clowder image endpoints
 * so timeline thumbnails avoid decoding full Retina screenshots while lightbox/downloads
 * continue fetching the untouched lossless original URL.
 */
export function appendImageWidthParam(url: string, maxWidth: number): string {
  const s = url.trim();
  if (!s || !Number.isFinite(maxWidth) || maxWidth <= 0) return url;
  if (!s.startsWith("/api/v1/")) return url;
  if (/(?:[?&])(?:w|download)=/i.test(s) || SKIP_RESIZE_EXT_RE.test(s)) return url;
  const isAttachment =
    s.startsWith("/api/v1/attachments/") || /^\/api\/v1\/topics\/[^/]+\/attachments\//.test(s);
  const isTopicRawFile =
    /^\/api\/v1\/topics\/[^/]+\/file\?/.test(s) && /(?:[?&])raw=(?:1|true)(?:&|$)/i.test(s);
  if (!isAttachment && !isTopicRawFile) return url;
  const sep = s.includes("?") ? "&" : "?";
  return `${s}${sep}w=${Math.round(maxWidth)}`;
}

/**
 * Resolve a Markdown image `src` into a display URL and optional local fileRef.
 * Shared by MarkdownContent rendering and topic gallery extraction so URLs always match.
 */
export function resolveMarkdownImageSrc(
  src: string | undefined,
  topicId?: string,
  basePath?: string,
  options?: { allowLocal?: boolean },
): { url: string; localFileRef?: string } | null {
  if (!src) return null;
  const s = src.trim();
  if (!s) return null;
  const allowLocal = options?.allowLocal ?? true;
  if (s.startsWith("http://") || s.startsWith("https://")) {
    return { url: s };
  }
  if (!allowLocal) {
    return isSafeDataImageUrl(s) ? { url: s } : null;
  }
  if (s.startsWith("data:") || s.startsWith("blob:") || s.startsWith("/api/")) {
    return { url: s };
  }
  if (topicId) {
    const localRef = basePath ? resolveRelativeFileRef(s, basePath) : s;
    return { url: topicFileRawUrl(topicId, localRef), localFileRef: localRef };
  }
  return { url: s };
}

function stripFencedCodeBlocks(md: string): string {
  return md.replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g, "$1");
}

function parseMarkdownImageTarget(rawTarget: string): { src: string; title?: string } | null {
  const trimmed = rawTarget.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("<")) {
    const closeIdx = trimmed.indexOf(">");
    if (closeIdx <= 1) return null;
    const src = trimmed.slice(1, closeIdx).trim();
    const rest = trimmed.slice(closeIdx + 1).trim();
    const titleMatch = rest.match(/^["']([\s\S]*?)["']$/);
    return src ? { src, title: titleMatch?.[1] } : null;
  }
  const spaceIdx = trimmed.search(/\s/);
  if (spaceIdx === -1) {
    return { src: trimmed };
  }
  const src = trimmed.slice(0, spaceIdx).trim();
  const rest = trimmed.slice(spaceIdx).trim();
  const titleMatch = rest.match(/^["']([\s\S]*?)["']$/);
  return src ? { src, title: titleMatch?.[1] } : null;
}

/**
 * Extract Markdown inline images (`![alt](url "title")`) in document order,
 * ignoring fenced code blocks.
 */
export function extractMarkdownImages(
  content: string | undefined,
  topicId?: string,
  basePath?: string,
  options?: { allowLocal?: boolean },
): LightboxImageItem[] {
  if (!content || !content.includes("![")) return [];
  const cleaned = stripFencedCodeBlocks(content);
  const out: LightboxImageItem[] = [];
  const re = /!\[([^\]]*)\]\(([^)\n]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(cleaned)) !== null) {
    const altRaw = match[1]?.trim() ?? "";
    const parsed = parseMarkdownImageTarget(match[2] ?? "");
    if (!parsed) continue;
    const resolved = resolveMarkdownImageSrc(parsed.src, topicId, basePath, options);
    if (!resolved) continue;
    const fallbackLabel = resolved.localFileRef
      ? parseLocalFileRef(resolved.localFileRef).basename
      : undefined;
    out.push({
      src: resolved.url,
      alt: altRaw || parsed.title || fallbackLabel,
      fileRef: resolved.localFileRef,
    });
  }
  return out;
}

function basenameOf(raw: string): string {
  const cleaned = raw.trim().replace(/[?#].*$/, "").replace(/\/+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? cleaned;
}

/**
 * Collect all visible images across a topic's public timeline in chronological order:
 * user/message image attachments, tool-call image outputs, and inline Markdown images.
 * Deduplicates by resolved `src` while preserving first appearance order.
 */
export function collectTopicImages(messages: readonly Message[], topicId?: string): LightboxImageItem[] {
  const result: LightboxImageItem[] = [];
  const seen = new Set<string>();

  const pushUnique = (item: LightboxImageItem) => {
    const key = item.src.trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    result.push(item);
  };

  for (const m of messages) {
    if (m.channel === "dm") continue;

    if (m.attachments && m.attachments.length > 0) {
      for (const att of m.attachments) {
        if (att.isImage && att.url) {
          pushUnique({
            src: att.url,
            alt: att.name,
            fileRef: att.path || undefined,
          });
        }
      }
    }

    if (m.toolEvents && m.toolEvents.length > 0) {
      for (const ev of m.toolEvents) {
        if (!ev.images || ev.images.length === 0) continue;
        for (const img of ev.images) {
          if (!img.url) continue;
          const label = img.name?.trim() || (img.path ? basenameOf(img.path) : tr("图片", "Image"));
          pushUnique({
            src: img.url,
            alt: label,
            fileRef: img.path || undefined,
          });
        }
      }
    }

    if (m.content) {
      const allowLocal = !(m.senderType === "event" && !m.eventMeta?.local);
      if (topicId && m.senderType === "user" && !m.eventMeta) {
        const { localFiles } = extractStandaloneLocalFileRefs(m.content);
        for (const f of localFiles) {
          if (f.isImage) {
            pushUnique({
              src: topicFileRawUrl(topicId, f.path),
              alt: f.name,
              fileRef: f.path,
            });
          }
        }
      }
      for (const img of extractMarkdownImages(m.content, topicId, undefined, { allowLocal })) {
        pushUnique(img);
      }
    }
  }

  return result;
}

/**
 * Resolve the gallery list and initial active index when opening an image in the lightbox.
 * If the caller already supplied an explicit `items` list (e.g. composer drafts), uses it directly;
 * otherwise matches against the topic's image stream and falls back cleanly to a single-item list.
 */
export function resolveLightboxGallery(
  clicked: LightboxOpenRequest,
  pool: readonly LightboxImageItem[],
): { items: LightboxImageItem[]; initialIndex: number } {
  if (clicked.items && clicked.items.length > 0) {
    const idx =
      typeof clicked.initialIndex === "number" &&
      clicked.initialIndex >= 0 &&
      clicked.initialIndex < clicked.items.length
        ? clicked.initialIndex
        : Math.max(
            0,
            clicked.items.findIndex((it) => it.src === clicked.src),
          );
    return { items: clicked.items, initialIndex: idx };
  }

  if (pool.length > 0) {
    let idx = pool.findIndex((it) => it.src === clicked.src);
    if (idx === -1 && clicked.fileRef) {
      idx = pool.findIndex((it) => it.fileRef && it.fileRef === clicked.fileRef);
    }
    if (idx !== -1) {
      return { items: [...pool], initialIndex: idx };
    }
  }

  return {
    items: [{ src: clicked.src, alt: clicked.alt, fileRef: clicked.fileRef }],
    initialIndex: 0,
  };
}

export function isToolSnapshot(src: string) {
  return /^\/api\/v1\/topics\/[^/]+\/attachments\/timg_[a-f0-9]{24}$/.test(src);
}

export function snapshotTitle(name: string) {
  return name.replace(/^timg_[a-f0-9]{24}__/, "");
}
