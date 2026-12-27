import { ApiError, type Locale, type Project } from "./api.ts";
import { tr } from "./i18n.ts";
import {
  RELAY_MAX_RAW_UPLOAD_BYTES,
  formatRemoteUploadTooLargeMessage,
} from "./relayClientHelpers.ts";
import { parseLoopDeepLink } from "./loopLink.ts";
import { parseTopicDeepLink } from "./topicLink.ts";

const SAFE_STANDARD_PROTOCOL_RE = /^(https?|ircs?|mailto|xmpp|tel):/i;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_RE = /^\\\\[^\\]+\\[^\\]+/;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon);base64,/i;
// Bare filename with trailing line/col spec (e.g. `LeadRoster.tsx:457`, `DESIGN.md:10-20`, `App.tsx:L45:3`).
// Requires a file extension dot before `:` and strictly a numeric/L-prefixed line spec after `:`,
// so dangerous URI schemes (`javascript:alert(1)`) or custom schemes (`obsidian://...`) never match.
const BARE_FILE_WITH_LINE_RE =
  /^[^/\\?#:\s]+\.[A-Za-z0-9]{1,16}:L?\d+(?:(?:[Cc:]\d+)?(?:-L?\d+(?:[Cc:]\d+)?)?)$/i;
const LINE_FRAGMENT_RE = /^L?(\d+)(?:[Cc:]\d+)?(?:-L?(\d+)(?:[Cc:]\d+)?)?$/i;

export function isSafeDataImageUrl(value: string): boolean {
  return SAFE_DATA_IMAGE_RE.test(value.trim());
}

export function isBareFileWithLineRef(value: string): boolean {
  return BARE_FILE_WITH_LINE_RE.test(value.trim());
}

/**
 * Normalizes safe local file hrefs/srcs BEFORE rehype-sanitize runs so that
 * `hast-util-sanitize` does not mistakenly treat `LeadRoster.tsx:457` or `C:\...`
 * as unknown URI schemes and strip the `href`/`src` attribute.
 */
const WINDOWS_DRIVE_ENCODED_RE = /^[A-Za-z]:(?:[\\/]|%5[Cc])/;
const WINDOWS_UNC_ENCODED_RE = /^(?:\\\\|%5[Cc]%5[Cc])/;

export function normalizeLocalFileHrefForSanitize(value: string): string {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return value;

  if (WINDOWS_DRIVE_ENCODED_RE.test(trimmed)) {
    const hashIdx = trimmed.indexOf("#");
    const pathPart = (hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed)
      .replace(/%5[Cc]|\\/g, "/")
      .replace(/ /g, "%20");
    const fragPart = hashIdx >= 0 ? trimmed.slice(hashIdx) : "";
    return `file:///${pathPart}${fragPart}`;
  }
  if (WINDOWS_UNC_ENCODED_RE.test(trimmed)) {
    const hashIdx = trimmed.indexOf("#");
    const normalized = (hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed)
      .replace(/%5[Cc]|\\/g, "/")
      .replace(/ /g, "%20");
    const rest = normalized.replace(/^\/+/, "");
    const fragPart = hashIdx >= 0 ? trimmed.slice(hashIdx) : "";
    return `file://${rest}${fragPart}`;
  }
  if (isBareFileWithLineRef(trimmed)) {
    return `./${trimmed}`;
  }
  return value;
}

interface HastLikeNode {
  type?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastLikeNode[];
}

function walkHastNormalizeFileHrefs(node: HastLikeNode | null | undefined): void {
  if (!node) return;
  if (node.type === "element" && node.properties) {
    if (node.tagName === "a" && typeof node.properties.href === "string") {
      node.properties.href = normalizeLocalFileHrefForSanitize(node.properties.href);
    } else if (node.tagName === "img" && typeof node.properties.src === "string") {
      node.properties.src = normalizeLocalFileHrefForSanitize(node.properties.src);
    } else if (node.tagName === "video") {
      if (typeof node.properties.src === "string") {
        node.properties.src = normalizeLocalFileHrefForSanitize(node.properties.src);
      }
      if (typeof node.properties.poster === "string") {
        node.properties.poster = normalizeLocalFileHrefForSanitize(node.properties.poster);
      }
    } else if (node.tagName === "source" && typeof node.properties.srcSet === "string") {
      node.properties.srcSet = node.properties.srcSet
        .split(/(?<=\s\d+(?:\.\d+)?[wx])\s*,\s*|\s*,\s+/)
        .map((entry) => {
          const m = entry.trim().match(/^(\S+)([\s\S]*)$/);
          if (!m) return entry;
          const normalized = normalizeLocalFileHrefForSanitize(m[1]);
          return m[2] ? `${normalized}${m[2]}` : normalized;
        })
        .join(", ");
    }
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      walkHastNormalizeFileHrefs(child);
    }
  }
}

export function rehypeNormalizeLocalFileHrefs() {
  return (tree: HastLikeNode) => {
    walkHastNormalizeFileHrefs(tree);
  };
}

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg", "ico"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v", "ogv"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "m4a", "ogg", "flac", "aac"]);

export type LocalFileMediaKind = "image" | "video" | "audio" | "pdf" | "html" | "dir" | "file";

export interface ParsedLocalFileRef {
  raw: string;
  /** Normalized decoded file path without line/fragment suffixes. */
  path: string;
  /** Human-readable path with optional :start-end suffix for tooltips. */
  displayPath: string;
  basename: string;
  startLine?: number;
  endLine?: number;
  isDirHint: boolean;
}

/**
 * Custom URL sanitizer for react-markdown that preserves local `file://` links,
 * Windows drive/UNC paths, relative workspace paths, and safe raster `data:image/*`
 * URIs while still blocking `javascript:`, `vbscript:`, `data:text/html`, etc.
 */
const MEMBER_DEEP_LINK_RE = /^clowder:\/\/member\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/i;

export function parseMemberDeepLink(raw: string): string | null {
  const m = MEMBER_DEEP_LINK_RE.exec(raw.trim());
  return m ? m[1] : null;
}

export function markdownUrlTransform(value: string, key?: string): string {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return "";

  if (WINDOWS_DRIVE_RE.test(trimmed) || WINDOWS_UNC_RE.test(trimmed)) {
    return trimmed;
  }
  if (isBareFileWithLineRef(trimmed)) {
    return trimmed;
  }
  if (/^file:\/\//i.test(trimmed)) {
    return trimmed;
  }
  if (parseTopicDeepLink(trimmed) || parseLoopDeepLink(trimmed) || parseMemberDeepLink(trimmed)) {
    return trimmed;
  }
  if (key === "src" && SAFE_DATA_IMAGE_RE.test(trimmed)) {
    return trimmed;
  }

  // Replicate react-markdown's defaultUrlTransform safety check for all other URLs.
  const colon = trimmed.indexOf(":");
  const questionMark = trimmed.indexOf("?");
  const numberSign = trimmed.indexOf("#");
  const slash = trimmed.indexOf("/");
  if (
    colon === -1 ||
    (slash !== -1 && colon > slash) ||
    (questionMark !== -1 && colon > questionMark) ||
    (numberSign !== -1 && colon > numberSign) ||
    SAFE_STANDARD_PROTOCOL_RE.test(trimmed)
  ) {
    return trimmed;
  }
  return "";
}

export type MarkdownHrefClassification =
  | { kind: "anchor" }
  | { kind: "external" }
  | { kind: "topic"; topicId: string; messageId?: string }
  | { kind: "loop"; loopId: string }
  | { kind: "member"; memberId: string }
  | { kind: "file"; fileRef: string };

/**
 * Classifies a Markdown link `href` into an external URL, in-page anchor, topic deep link,
 * loop deep link, member settings deep link, or local file reference.
 */
export function classifyMarkdownHref(href: string | undefined): MarkdownHrefClassification {
  const raw = (href ?? "").trim();
  if (!raw || raw.startsWith("#")) {
    return { kind: "anchor" };
  }
  const topicRef = parseTopicDeepLink(raw);
  if (topicRef) {
    return topicRef.messageId
      ? { kind: "topic", topicId: topicRef.topicId, messageId: topicRef.messageId }
      : { kind: "topic", topicId: topicRef.topicId };
  }
  const loopRef = parseLoopDeepLink(raw);
  if (loopRef) {
    return { kind: "loop", loopId: loopRef.loopId };
  }
  const memberId = parseMemberDeepLink(raw);
  if (memberId) {
    return { kind: "member", memberId };
  }
  if (raw.startsWith("//") || raw.startsWith("?")) {
    return { kind: "external" };
  }
  if (SAFE_STANDARD_PROTOCOL_RE.test(raw)) {
    return { kind: "external" };
  }
  if (
    /^file:\/\//i.test(raw) ||
    WINDOWS_DRIVE_RE.test(raw) ||
    WINDOWS_UNC_RE.test(raw) ||
    isBareFileWithLineRef(raw) ||
    raw.startsWith("/") ||
    raw.startsWith("~/") ||
    raw.startsWith("~\\")
  ) {
    return { kind: "file", fileRef: raw };
  }
  // Reject unknown custom URI schemes (e.g. slack://, obsidian://, vscode://) as external.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)) {
    return { kind: "external" };
  }
  // Relative workspace file link (e.g. `DESIGN.md`, `./AGENTS.md`, `internal/engine/engine.go#L10`).
  return { kind: "file", fileRef: raw };
}

function safeDecodeURIComponent(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function isAbsoluteFilePath(p: string): boolean {
  const trimmed = p.trim();
  return (
    trimmed.startsWith("/") ||
    WINDOWS_DRIVE_RE.test(trimmed) ||
    WINDOWS_UNC_RE.test(trimmed) ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\")
  );
}

export function basenameOfPath(p: string): string {
  const clean = p.replace(/[\\/]+$/, "");
  if (!clean) return p;
  const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export function parentDirOfPath(p: string): string {
  const clean = p.replace(/[\\/]+$/, "");
  if (!clean) return p;
  const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (idx < 0) return "";
  if (idx === 0) return "/";
  // Preserve Windows drive root `C:\`
  if (idx === 2 && WINDOWS_DRIVE_RE.test(clean)) {
    return clean.slice(0, 3);
  }
  return clean.slice(0, idx);
}

/**
 * Resolves a relative local file reference (e.g. `./arch.md#L10`, `../INDEX.md`, `assets/a.png`)
 * against a document's parent directory (`baseDir`), preserving line suffixes and trailing slashes.
 * Already-absolute references (`/abs`, `~/...`, `C:\...`, `file://...`) are returned unchanged.
 */
export function resolveRelativeFileRef(fileRef: string, baseDir: string): string {
  const trimmedBase = baseDir.trim();
  if (!trimmedBase) return fileRef;
  const parsed = parseLocalFileRef(fileRef);
  if (!parsed.path || isAbsoluteFilePath(parsed.path)) {
    return fileRef;
  }

  const useBackslash = trimmedBase.includes("\\") && !trimmedBase.includes("/");
  const sep = useBackslash ? "\\" : "/";
  const normBase = trimmedBase.replace(/\\/g, "/").replace(/\/+$/, "");

  let prefix = "";
  let restBase = normBase;
  const driveMatch = normBase.match(/^([A-Za-z]:)(?:\/(.*))?$/);
  const uncMatch = normBase.match(/^(\/\/[^/]+\/[^/]+)(?:\/(.*))?$/);
  if (driveMatch) {
    prefix = `${driveMatch[1]}${sep}`;
    restBase = driveMatch[2] ?? "";
  } else if (uncMatch) {
    prefix = `${useBackslash ? uncMatch[1].replace(/\//g, "\\") : uncMatch[1]}${sep}`;
    restBase = uncMatch[2] ?? "";
  } else if (normBase === "~" || normBase.startsWith("~/")) {
    prefix = `~${sep}`;
    restBase = normBase === "~" ? "" : normBase.slice(2);
  } else if (normBase.startsWith("/")) {
    prefix = "/";
    restBase = normBase.slice(1);
  }

  const stack: string[] = [];
  for (const seg of restBase.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!prefix) {
        stack.push("..");
      }
    } else {
      stack.push(seg);
    }
  }
  for (const seg of parsed.path.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!prefix) {
        stack.push("..");
      }
    } else {
      stack.push(seg);
    }
  }

  let joined = `${prefix}${stack.join(sep)}`;
  if (!joined) joined = prefix || ".";
  if (parsed.isDirHint && !joined.endsWith(sep)) {
    joined += sep;
  }
  if (parsed.startLine && parsed.startLine > 0) {
    joined +=
      parsed.endLine && parsed.endLine > parsed.startLine
        ? `:${parsed.startLine}-${parsed.endLine}`
        : `:${parsed.startLine}`;
  }
  return joined;
}

/**
 * Parses a local file reference (`file://...`, POSIX path, Windows path, or relative path)
 * into a decoded path + optional line range.
 */
export function parseLocalFileRef(raw: string): ParsedLocalFileRef {
  let s = raw.trim();
  let startLine: number | undefined;
  let endLine: number | undefined;

  if (/^file:\/\//i.test(s)) {
    let rest = s.slice("file://".length);
    // Extract #fragment first so URL decoding doesn't eat it.
    const hashIdx = rest.indexOf("#");
    if (hashIdx >= 0) {
      const frag = rest.slice(hashIdx + 1);
      const fm = frag.match(LINE_FRAGMENT_RE);
      if (fm) {
        startLine = Number(fm[1]);
        if (fm[2]) endLine = Number(fm[2]);
      }
      rest = rest.slice(0, hashIdx);
    }
    // Strip optional `localhost` host: file://localhost/Users/... -> /Users/...
    if (/^localhost\//i.test(rest)) {
      rest = rest.slice("localhost".length);
    } else if (/^[A-Za-z]:\//.test(rest)) {
      // Two-slash Windows drive URI: file://C:/Users/... -> C:/Users/...
    } else if (!rest.startsWith("/") && rest.includes("/")) {
      // UNC host: file://server/share/file.txt -> //server/share/file.txt
      rest = "//" + rest;
    }
    rest = safeDecodeURIComponent(rest);
    // Strip leading slash before Windows drive letter: /C:/Users/... -> C:/Users/...
    if (/^\/[A-Za-z]:[\\/]/.test(rest)) {
      rest = rest.slice(1);
    }
    s = rest;
  } else {
    const hashIdx = s.indexOf("#");
    if (hashIdx > 0) {
      const frag = s.slice(hashIdx + 1);
      const fm = frag.match(LINE_FRAGMENT_RE);
      if (fm) {
        startLine = Number(fm[1]);
        if (fm[2]) endLine = Number(fm[2]);
        s = s.slice(0, hashIdx);
      }
    }
    // Decode percent-encoded relative markdown links like `docs/my%20note.md`.
    if (/%[0-9A-Fa-f]{2}/.test(s)) {
      s = safeDecodeURIComponent(s);
    }
  }

  // Extract trailing :start-end, :Lstart-Lend, :line:col, :Lline, or :line without breaking Windows drive letters `C:\...`.
  const colonRange = s.match(/:L?(\d+)(?:[Cc]\d+)?-L?(\d+)(?:[Cc]\d+)?$/i);
  if (colonRange && (colonRange.index ?? 0) > 1) {
    startLine = Number(colonRange[1]);
    endLine = Number(colonRange[2]);
    s = s.slice(0, colonRange.index);
  } else {
    const colonLineCol = s.match(/:L?(\d+):(\d+)$/i);
    if (colonLineCol && (colonLineCol.index ?? 0) > 1) {
      startLine = Number(colonLineCol[1]);
      s = s.slice(0, colonLineCol.index);
    } else {
      const colonLine = s.match(/:L?(\d+)(?:[Cc]\d+)?$/i);
      if (colonLine && (colonLine.index ?? 0) > 1) {
        startLine = Number(colonLine[1]);
        s = s.slice(0, colonLine.index);
      }
    }
  }

  const isDirHint = s.length > 1 && (s.endsWith("/") || s.endsWith("\\"));
  const cleanPath = isDirHint ? s.replace(/[\\/]+$/, "") : s;
  const lineSuffix =
    startLine && startLine > 0
      ? endLine && endLine > startLine
        ? `:${startLine}-${endLine}`
        : `:${startLine}`
      : "";

  return {
    raw,
    path: cleanPath,
    displayPath: `${cleanPath}${lineSuffix}`,
    basename: basenameOfPath(cleanPath) || cleanPath || raw,
    startLine,
    endLine,
    isDirHint,
  };
}

export function classifyFileRefMediaKind(fileRef: string): LocalFileMediaKind {
  const parsed = parseLocalFileRef(fileRef);
  if (parsed.isDirHint) return "dir";
  const base = parsed.basename.toLowerCase();
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "file";
  const ext = base.slice(dot + 1);
  if (IMAGE_EXTS.has(ext)) return "image";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (ext === "pdf") return "pdf";
  if (ext === "html" || ext === "htm") return "html";
  return "file";
}

function normalizeSlashes(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

function joinProjectPath(root: string, rel: string): string {
  const cleanRel = rel.replace(/^\.[\\/]/, "").replace(/^[\\/]+/, "");
  const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  const cleanRoot = root.replace(/[\\/]+$/, "");
  const normalizedRel = sep === "\\" ? cleanRel.replace(/\//g, "\\") : cleanRel.replace(/\\/g, "/");
  return cleanRel ? `${cleanRoot}${sep}${normalizedRel}` : cleanRoot;
}

/**
 * Resolves a fileRef into a canonical path string so tabs opened from Markdown links,
 * inline code refs, and the file tree deduplicate cleanly across macOS/Linux/Windows.
 */
export function canonicalizeFileRef(fileRef: string, projects: Project[]): string {
  const parsed = parseLocalFileRef(fileRef);
  const base = parsed.path;
  if (!base) return base;
  if (isAbsoluteFilePath(base)) {
    return normalizeSlashes(base);
  }

  const slashPath = base.replace(/\\/g, "/").replace(/^\.\//, "");
  const slashIdx = slashPath.indexOf("/");
  if (slashIdx > 0) {
    const firstSeg = slashPath.slice(0, slashIdx);
    const rest = slashPath.slice(slashIdx + 1);
    const matched = projects.find((p) => p.name === firstSeg);
    if (matched) {
      return normalizeSlashes(joinProjectPath(matched.path, rest));
    }
  }

  const primary = projects[0];
  if (primary) {
    return normalizeSlashes(joinProjectPath(primary.path, slashPath));
  }
  return normalizeSlashes(slashPath);
}

/**
 * Checks whether a fileRef resolves inside one of the attached projects and returns
 * the matched project and slash-separated relative path (or null if outside).
 */
export function matchProjectRelativePath(
  fileRef: string,
  projects: Project[],
): { project: Project; absPath: string; relPath: string } | null {
  if (projects.length === 0) return null;
  const parsed = parseLocalFileRef(fileRef);
  const base = parsed.path;
  if (!base) return null;

  if (isAbsoluteFilePath(base)) {
    const normBase = normalizeSlashes(base);
    const isWin = WINDOWS_DRIVE_RE.test(normBase) || normBase.startsWith("//");
    const cmpBase = isWin ? normBase.toLowerCase() : normBase;
    for (const proj of projects) {
      const normRoot = normalizeSlashes(proj.path);
      const cmpRoot = isWin ? normRoot.toLowerCase() : normRoot;
      if (cmpBase === cmpRoot) {
        return { project: proj, absPath: proj.path, relPath: "" };
      }
      if (cmpBase.startsWith(`${cmpRoot}/`)) {
        const rel = normBase.slice(normRoot.length + 1);
        return { project: proj, absPath: joinProjectPath(proj.path, rel), relPath: rel };
      }
    }
    return null;
  }

  const slashPath = base.replace(/\\/g, "/").replace(/^\.\//, "");
  if (slashPath === ".." || slashPath.startsWith("../")) {
    return null;
  }
  const slashIdx = slashPath.indexOf("/");
  if (slashIdx > 0) {
    const firstSeg = slashPath.slice(0, slashIdx);
    const rest = slashPath.slice(slashIdx + 1);
    const matched = projects.find((p) => p.name === firstSeg);
    if (matched) {
      return {
        project: matched,
        absPath: joinProjectPath(matched.path, rest),
        relPath: rest,
      };
    }
  }

  const primary = projects[0];
  return {
    project: primary,
    absPath: joinProjectPath(primary.path, slashPath),
    relPath: slashPath,
  };
}

export type HostOSKind = "darwin" | "windows" | "linux";

export function detectFallbackHostOS(): HostOSKind {
  if (typeof navigator === "undefined") return "darwin";
  const ua = `${navigator.platform || ""} ${navigator.userAgent || ""}`;
  if (/Win/i.test(ua)) return "windows";
  if (/Mac|iPhone|iPad/i.test(ua)) return "darwin";
  return "linux";
}

export function normalizeHostOS(os?: string): HostOSKind {
  const lower = (os ?? "").trim().toLowerCase();
  if (lower === "darwin" || lower === "macos" || lower === "mac") return "darwin";
  if (lower === "windows" || lower === "win32" || lower === "win") return "windows";
  if (lower === "linux") return "linux";
  return detectFallbackHostOS();
}

export function getFileManagerName(os?: string): string {
  switch (normalizeHostOS(os)) {
    case "darwin":
      return "Finder";
    case "windows":
      return tr("文件资源管理器", "File Explorer");
    default:
      return tr("文件管理器", "File Manager");
  }
}

export function getRevealActionLabel(os?: string): string {
  switch (normalizeHostOS(os)) {
    case "darwin":
      return tr("在 Finder 中显示", "Reveal in Finder");
    case "windows":
      return tr("在文件资源管理器中显示", "Show in File Explorer");
    default:
      return tr("在文件管理器中显示", "Show in File Manager");
  }
}

// Keep in sync with internal/server/attachments.go (maxAttachmentsPerMsg / maxAttachmentBytes).
export const MAX_ATTACHMENTS_PER_MSG = 16;
export const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;
// Keep in sync with internal/relay/ws_transport.go (MaxTunnelRawMediaBytes).
export const REMOTE_TUNNEL_MAX_VIDEO_BYTES = RELAY_MAX_RAW_UPLOAD_BYTES;
// Keep in sync with internal/server/topic_file_preview.go (maxRichMediaBytes).
export const LAN_MAX_VIDEO_DOWNLOAD_BYTES = 64 * 1024 * 1024;
// Keep in sync with internal/server/works.go (maxWorkVideoBytes).
export const MAX_WORK_VIDEO_BYTES = 1024 * 1024 * 1024;

export function getAttachmentUploadLimitBytes(isRemoteMode: boolean): number {
  return isRemoteMode ? REMOTE_TUNNEL_MAX_VIDEO_BYTES : MAX_ATTACHMENT_BYTES;
}

export function formatAttachmentOversizeMessage(
  fileName: string,
  isRemoteMode: boolean,
  locale?: Locale,
): string {
  if (isRemoteMode) {
    return formatRemoteUploadTooLargeMessage(fileName, locale);
  }
  const name = fileName || tr("文件", "File", locale);
  return tr(`${name} 超过 32 MB 上限`, `${name} exceeds the 32 MB limit`, locale);
}

export function getVideoSaveWorkLimitKind(
  previewKind: string,
  size: number,
  isRemoteMode: boolean,
  canPublishLocal?: boolean,
): "remote_oversized" | "lan_oversized" | "work_oversized" | null {
  if (previewKind !== "video") return null;
  if (isRemoteMode && size > REMOTE_TUNNEL_MAX_VIDEO_BYTES) return "remote_oversized";
  if (canPublishLocal === false && size > LAN_MAX_VIDEO_DOWNLOAD_BYTES) return "lan_oversized";
  if (size > MAX_WORK_VIDEO_BYTES) return "work_oversized";
  return null;
}

export function describeFilePreviewError(
  errorInfo: { code?: string; message: string },
  locale?: Locale,
): { title: string; subtitle: string } {
  if (errorInfo.code === "remote_video_too_large") {
    return {
      title: tr("暂不支持远程预览大视频", "Large video preview unavailable remotely", locale),
      subtitle: tr(
        "当前远程连接暂不支持预览大视频，请在本机打开。",
        "This remote connection cannot preview large videos right now. Open it on the host machine.",
        locale,
      ),
    };
  }
  if (
    errorInfo.code === "request_too_large" ||
    /file too large|request entity too large|\b413\b/i.test(errorInfo.message)
  ) {
    return {
      title: tr("文件过大，暂无法直接预览", "File is too large to preview", locale),
      subtitle: tr(
        "该文件超过了当前预览大小限制，你可以下载或用默认应用打开查看。",
        "This file exceeds the current preview limit. Download it or open it in your default app.",
        locale,
      ),
    };
  }
  if (errorInfo.code === "permission_denied") {
    return {
      title: tr("无权读取该文件", "Permission denied", locale),
      subtitle: tr(
        "当前系统账号没有此文件或目录的读取权限；你可以尝试在文件管理器中查看。",
        "Your system account does not have permission to read this file or folder. Try opening it in your file manager.",
        locale,
      ),
    };
  }
  if (errorInfo.code === "unresolved_path") {
    return {
      title: tr("无法定位该文件", "Unable to locate file", locale),
      subtitle: tr(
        "仅包含文件名或相对路径，未在当前关联项目及本话题读取记录中找到对应文件。",
        "Only a filename or relative path was provided, and no matching file was found in attached projects or this topic's history.",
        locale,
      ),
    };
  }
  if (errorInfo.code === "not_found") {
    return {
      title: tr("找不到该文件", "File not found", locale),
      subtitle: tr(
        "文件可能已被移动、重命名或清理。",
        "This file may have been moved, renamed, or removed.",
        locale,
      ),
    };
  }
  return {
    title: tr("无法预览文件", "Unable to preview file", locale),
    subtitle: errorInfo.message,
  };
}

export function formatFileActionError(err: unknown, fallback: string, locale?: Locale): string {
  const code = err instanceof ApiError ? err.code : undefined;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (code === "unresolved_path" || /cannot be resolved/i.test(msg)) {
    return tr(
      "无法定位该文件（仅含文件名或相对路径，未在关联项目及本话题记录中找到）",
      "Unable to locate file (only a filename or relative path was provided; not found in attached projects or topic history)",
      locale,
    );
  }
  if (!msg) return fallback;
  if (/not found/i.test(msg)) {
    return tr("找不到该文件（可能已被移动或删除）", "File not found (it may have been moved or deleted)", locale);
  }
  if (/only available on localhost/i.test(msg)) {
    return tr("仅限本机访问时打开本地文件管理器", "Local file manager can only be opened on localhost", locale);
  }
  if (/executable files cannot be launched/i.test(msg)) {
    return tr("出于安全限制，可执行文件请通过文件管理器查看", "For security, open executable files via your file manager", locale);
  }
  return msg;
}
