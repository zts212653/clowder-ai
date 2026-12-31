import { parseCodePathRef } from "./codePathRef.ts";
import type { LocalPathInsertInput } from "./composerHighlight.ts";
import { tr } from "./i18n.ts";

export type FileVisualKind =
  | "pdf"
  | "sheet"
  | "code"
  | "zip"
  | "doc"
  | "dir"
  | "img"
  | "video"
  | "audio"
  | "file";

export interface LocalFileBlockItem {
  path: string;
  name: string;
  isDir: boolean;
  size?: number;
  isImage: boolean;
}

const SHEET_EXTS = new Set(["csv", "tsv", "xlsx", "xls", "ods", "numbers"]);
const ZIP_EXTS = new Set(["zip", "tar", "gz", "tgz", "7z", "rar", "bz2", "xz", "zst", "dmg", "pkg"]);
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg", "ico", "heic", "heif"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v", "ogv", "avi", "mkv"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "m4a", "ogg", "flac", "aac"]);
const DOC_EXTS = new Set(["md", "mdx", "markdown", "txt", "rtf", "doc", "docx", "ppt", "pptx", "epub", "key", "pages"]);
const CODE_EXTS = new Set([
  "go", "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts",
  "py", "rs", "rb", "java", "kt", "kts", "swift", "c", "h", "cc", "cpp", "hpp", "cs",
  "css", "scss", "less", "html", "htm", "vue", "svelte", "sql", "proto", "graphql", "gql",
  "php", "lua", "r", "tex", "json", "jsonc", "jsonl", "ndjson", "yaml", "yml", "toml",
  "xml", "ini", "env", "conf", "cfg", "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
  "diff", "patch",
]);

const EXPLICIT_WIN_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const EXPLICIT_WIN_UNC_RE = /^\\\\[^\\]+\\[^\\]+/;
const STANDALONE_BACKTICK_LINE_RE = /^\s*`[^`\r\n]+`(?:\s+`[^`\r\n]+`)*\s*$/;
const BACKTICK_TOKEN_RE = /`([^`\r\n]+)`/g;
const FENCE_LINE_RE = /^\s*(?:```|~~~)/;

export function extractFileExtension(name: string): string {
  const clean = name.trim().replace(/[\\/]+$/, "");
  const base = clean.split(/[\\/]/).pop() ?? clean;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function isRasterImagePath(name: string): boolean {
  return IMAGE_EXTS.has(extractFileExtension(name));
}

export function classifyFileVisualKind(name: string, isDir?: boolean): FileVisualKind {
  if (isDir) return "dir";
  const ext = extractFileExtension(name);
  if (ext === "pdf") return "pdf";
  if (SHEET_EXTS.has(ext)) return "sheet";
  if (ZIP_EXTS.has(ext)) return "zip";
  if (IMAGE_EXTS.has(ext)) return "img";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (DOC_EXTS.has(ext)) return "doc";
  if (CODE_EXTS.has(ext)) return "code";
  return "file";
}

export function formatFileExtLabel(name: string, isDir?: boolean): string {
  if (isDir) return tr("文件夹", "Folder");
  const ext = extractFileExtension(name);
  if (ext && /^[a-z0-9]{1,8}$/.test(ext)) return ext.toUpperCase();
  return tr("文件", "File");
}

export function basenameFromLocalPath(rawPath: string, isDir?: boolean): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
  const base = trimmed.split(/[\\/]/).filter(Boolean).pop() ?? trimmed;
  return isDir && base && !base.endsWith("/") ? `${base}/` : base;
}

export function normalizeLocalPathInput(
  rawItem: string | (LocalPathInsertInput & { name?: string; size?: number }),
): LocalFileBlockItem | null {
  const rawPath = (typeof rawItem === "string" ? rawItem : rawItem.path).trim();
  if (!rawPath) return null;
  const trailingDir = rawPath.endsWith("/") || rawPath.endsWith("\\");
  const isDir = typeof rawItem === "string" ? trailingDir : Boolean(rawItem.isDir || trailingDir);
  let normalizedPath = rawPath;
  if (isDir && !normalizedPath.endsWith("/") && !normalizedPath.endsWith("\\")) {
    const sep = normalizedPath.includes("\\") && !normalizedPath.includes("/") ? "\\" : "/";
    normalizedPath += sep;
  }
  const explicitName = typeof rawItem === "string" ? "" : (rawItem.name ?? "").trim();
  const base = explicitName || basenameFromLocalPath(normalizedPath, false);
  const name = isDir && base && !base.endsWith("/") ? `${base}/` : base;
  const size = typeof rawItem === "string" ? undefined : rawItem.size;
  return {
    path: normalizedPath,
    name: name || normalizedPath,
    isDir,
    size: typeof size === "number" && Number.isFinite(size) && size > 0 ? size : undefined,
    isImage: !isDir && isRasterImagePath(name || normalizedPath),
  };
}

/**
 * Formats composer text + zero-copy local file blocks into the wire message content.
 * Local file paths are placed on trailing standalone lines so CLI agents read them directly
 * while the timeline cleanly renders them back as white-island file blocks.
 */
export function formatComposerSubmitContent(
  text: string,
  localFiles: readonly Pick<LocalFileBlockItem, "path" | "isDir">[],
): string {
  const trimmedText = text.trim();
  const tokens: string[] = [];
  for (const item of localFiles) {
    let p = item.path.trim();
    if (!p) continue;
    if (item.isDir && !p.endsWith("/") && !p.endsWith("\\")) {
      const sep = p.includes("\\") && !p.includes("/") ? "\\" : "/";
      p += sep;
    }
    tokens.push(p.includes("`") ? p : `\`${p}\``);
  }
  if (tokens.length === 0) return trimmedText;
  const block = tokens.join("\n");
  return trimmedText ? `${trimmedText}\n\n${block}` : block;
}

export function prepareDraftSubmit(draft: {
  text: string;
  attachments: readonly {
    status: string;
    server?: { id?: string };
    localPath?: { path: string; isDir?: boolean };
  }[];
}): { content: string; serverIds: string[]; hasReady: boolean } {
  const serverIds: string[] = [];
  const localFiles: Pick<LocalFileBlockItem, "path" | "isDir">[] = [];
  for (const a of draft.attachments) {
    if (a.status !== "ready") continue;
    if (a.server?.id) serverIds.push(a.server.id);
    else if (a.localPath?.path) localFiles.push({ path: a.localPath.path, isDir: Boolean(a.localPath.isDir) });
  }
  const content = formatComposerSubmitContent(draft.text, localFiles);
  return { content, serverIds, hasReady: content.length > 0 || serverIds.length > 0 };
}

function isExplicitAbsoluteLocalPath(s: string): boolean {
  if (s.startsWith("file://")) return true;
  if (s.startsWith("~/") || s.startsWith("~\\")) return true;
  if (EXPLICIT_WIN_DRIVE_RE.test(s) || EXPLICIT_WIN_UNC_RE.test(s)) return true;
  return s.startsWith("/") && !s.startsWith("//") && !s.startsWith("/*") && s.length > 1;
}

function parseStandaloneLocalFileLine(line: string): LocalFileBlockItem[] | null {
  if (!STANDALONE_BACKTICK_LINE_RE.test(line)) return null;
  const items: LocalFileBlockItem[] = [];
  BACKTICK_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BACKTICK_TOKEN_RE.exec(line)) !== null) {
    const rawInner = m[1].trim();
    if (!isExplicitAbsoluteLocalPath(rawInner)) return null;
    const ref = parseCodePathRef(rawInner);
    if (!ref || ref.startLine !== undefined || ref.endLine !== undefined) return null;
    const normalized = normalizeLocalPathInput({ path: ref.path, isDir: ref.isDir });
    if (!normalized) return null;
    items.push(normalized);
  }
  return items.length > 0 ? items : null;
}

function hasUnclosedFence(lines: readonly string[]): boolean {
  let open = false;
  for (const line of lines) {
    if (FENCE_LINE_RE.test(line)) open = !open;
  }
  return open;
}

/**
 * Extracts standalone trailing (or whole-message) backticked explicit local file/directory
 * paths from a trusted local user message so they render as white-island file blocks instead
 * of raw path code chips, while keeping inline code/file references inside prose intact.
 */
export function extractStandaloneLocalFileRefs(content: string): {
  remainingContent: string;
  localFiles: LocalFileBlockItem[];
} {
  if (!content || !content.includes("`")) {
    return { remainingContent: content, localFiles: [] };
  }
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  let cutIdx = lines.length;
  const collectedGroups: LocalFileBlockItem[][] = [];

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.trim() === "") {
      if (collectedGroups.length > 0) cutIdx = i;
      continue;
    }
    const parsed = parseStandaloneLocalFileLine(line);
    if (!parsed) break;
    collectedGroups.push(parsed);
    cutIdx = i;
  }

  if (collectedGroups.length === 0) {
    return { remainingContent: content, localFiles: [] };
  }

  const prefixLines = lines.slice(0, cutIdx);
  if (hasUnclosedFence(prefixLines)) {
    return { remainingContent: content, localFiles: [] };
  }

  const seen = new Set<string>();
  const localFiles: LocalFileBlockItem[] = [];
  for (const group of collectedGroups.reverse()) {
    for (const item of group) {
      if (seen.has(item.path)) continue;
      seen.add(item.path);
      localFiles.push(item);
    }
  }

  const remainingContent = prefixLines.join("\n").trimEnd();
  return { remainingContent, localFiles };
}
