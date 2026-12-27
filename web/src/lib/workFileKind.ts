import type { WorkKind } from "./api.ts";

// Shared preview decision for the work library, workbench tab and message cards.
const TEXT_EXT =
  "txt text csv md markdown ts tsx js jsx json yaml yml toml xml html css scss less svg sql go rs py java kt swift sh bash ps1 bat cmd log";
const BINARY_EXT =
  "docx doc pptx ppt xlsx xls rtf odt ods odp epub zip rar 7z gz tgz tar bz2 xz pdf exe dll so dylib bin wasm png jpg jpeg gif webp bmp ico avif mp4 webm mov avi mkv mp3 wav flac ogg m4a woff woff2 ttf otf eot sqlite db class jar apk dmg iso";
const BINARY_MIME =
  /^application\/(pdf|zip|x-zip-compressed|gzip|x-7z-compressed|x-rar-compressed|msword|vnd\.(ms-|openxmlformats-officedocument\.|oasis\.opendocument\.))/;
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg", "ico"]);
const MEDIA_EXT = new Set(["mp3", "wav", "m4a", "ogg", "flac", "aac", "mp4", "webm", "mov"]);
const NON_HTML_ACTIVE_EXT = new Set([
  "xhtml", "xht", "shtml", "shtm", "mhtml", "mht", "xml", "xsl", "xslt",
  "rdf", "rss", "atom", "mathml", "mml", "xul", "swf", "htc", "svgz",
]);
const NON_HTML_ACTIVE_MIME = new Set([
  "application/xhtml+xml", "text/xml", "application/xml", "text/xsl",
  "application/xslt+xml", "application/rdf+xml", "application/rss+xml",
  "application/atom+xml", "application/mathml+xml", "text/mathml",
  "text/webviewhtml", "text/cache-manifest", "multipart/related",
  "message/rfc822", "multipart/x-mixed-replace", "application/x-shockwave-flash",
]);

function extractFileExt(fileName?: string): string {
  const base = (fileName ?? "").trim().split(/[\\/]/).pop()?.split(/[?#]/)[0].toLowerCase() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1) : "";
}

/**
 * Resolves the rendering kind of a specific work version from its own filename and MIME type,
 * preventing a newer version's mutable work-level `work.kind` (e.g. "html") from leaking onto
 * older non-HTML versions such as `.xhtml` or `.svg`.
 */
export function resolveWorkVersionKind(
  fileName?: string,
  mimeType?: string,
  fallbackKind?: WorkKind,
): WorkKind {
  const ext = extractFileExt(fileName);
  const mime = (mimeType ?? "").split(";")[0].trim().toLowerCase();
  if (!ext && !mime) return fallbackKind ?? "doc";
  if (
    NON_HTML_ACTIVE_EXT.has(ext) ||
    NON_HTML_ACTIVE_MIME.has(mime) ||
    (mime.endsWith("+xml") && mime !== "image/svg+xml")
  ) {
    return "doc";
  }
  if (ext === "svg" || mime === "image/svg+xml") return "image";
  if (ext === "html" || ext === "htm" || mime === "text/html") return "html";
  if (IMAGE_EXT.has(ext) || mime.startsWith("image/")) return "image";
  if (MEDIA_EXT.has(ext) || mime.startsWith("audio/") || mime.startsWith("video/")) return "media";
  return "doc";
}

export function isOfficeDocument(fileName: string): boolean {
  return /\.(docx?|pptx?|xlsx?)$/i.test(fileName);
}

export function resolveWorkFileKind(
  fileName?: string,
  mimeType?: string,
  hasProvider = false,
): "content_provider" | "pdf" | "markdown" | "text" | "unsupported" {
  if (hasProvider) return "content_provider";
  const ext = extractFileExt(fileName);
  const mime = (mimeType ?? "").split(";")[0].trim().toLowerCase();
  if (ext === "pdf" || mime === "application/pdf") return "pdf";
  if (BINARY_EXT.split(" ").includes(ext) || BINARY_MIME.test(mime)) return "unsupported";
  if (ext === "md" || ext === "markdown" || mime.includes("markdown")) return "markdown";
  return TEXT_EXT.split(" ").includes(ext) || mime.startsWith("text/") ? "text" : "unsupported";
}

function normalizeDocCompare(text: string): string {
  return text
    .replace(/^#+\s*/, "")
    .toLowerCase()
    .replace(/[\s·•—–\-_.,:;!?()[\]{}"'“”‘’《》【】（）·/\\]+/g, "");
}

function isDuplicateLead(lead: string, workTitle?: string): boolean {
  if (!lead || !workTitle) return false;
  const a = normalizeDocCompare(lead);
  const b = normalizeDocCompare(workTitle);
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  return shorter.length >= 4 && longer.startsWith(shorter);
}

export function workDocPreview(
  fileName?: string,
  mimeType?: string,
  excerpt?: string,
  workTitle?: string,
) {
  const kind = resolveWorkFileKind(fileName, mimeType);
  const lines = kind !== "markdown" && kind !== "text"
    ? []
    : (excerpt ?? "").split("\n").map(line => line.trim()).filter(Boolean);
  let lead = kind === "markdown" && lines.length > 1 ? (lines.shift() ?? "") : "";
  if (lead && isDuplicateLead(lead, workTitle)) {
    lead = "";
  }
  const ext = extractFileExt(fileName).toUpperCase();
  return { lead, body: lines.join("\n"), kind, ext };
}

export function workCardSecondaryLabel(params: {
  agentName?: string;
  projectName?: string;
  kindLabel: string;
}): string {
  const agent = params.agentName?.trim();
  if (agent) return agent;
  const proj = params.projectName?.trim();
  return proj || params.kindLabel;
}

export function workCardHoverOrigin(params: {
  projectName?: string;
  topicLabel?: string;
}): string {
  const parts = [params.projectName?.trim(), params.topicLabel?.trim()].filter(Boolean);
  return parts.join(" · ");
}
