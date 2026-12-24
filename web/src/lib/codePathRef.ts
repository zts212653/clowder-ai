const KNOWN_CODE_EXTENSIONS = new Set([
  "go", "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts",
  "py", "rs", "rb", "java", "kt", "kts", "swift", "c", "h", "cc", "cpp", "hpp", "cs",
  "sh", "zsh", "bash", "fish", "sql", "json", "jsonc", "jsonl", "ndjson", "yaml", "yml", "toml", "ini", "env",
  "xml", "html", "htm", "css", "scss", "less", "svg", "md", "mdx", "txt", "csv", "tsv", "log",
  "diff", "patch", "proto", "graphql", "gql", "lua", "php", "r", "tex", "conf", "cfg",
  "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "heic", "heif", "tif", "tiff", "pdf",
  "mp4", "webm", "mov", "m4v", "avi", "mkv", "mp3", "wav", "m4a", "ogg", "flac", "aac",
  "zip", "tar", "gz", "tgz", "7z", "rar", "bz2", "xz", "zst",
  "xlsx", "xls", "docx", "doc", "pptx", "ppt", "epub", "rtf",
  "parquet", "db", "sqlite", "sqlite3", "npy", "npz", "pt", "pth", "ckpt", "safetensors", "gguf", "onnx",
  "bin", "wasm", "dmg", "pkg", "apk", "ipa",
]);

const KNOWN_BARE_FILENAMES = new Set([
  "Makefile", "GNUmakefile", "Dockerfile", "AGENTS.md", "CLAUDE.md", "README.md",
  "DESIGN.md", "CHANGELOG.md", "LICENSE", "go.mod", "go.sum", "package.json",
  "tsconfig.json", "vite.config.ts", ".gitignore",
]);

const KNOWN_POSIX_ROOT_DIRS = new Set([
  // macOS / BSD
  "Users", "Applications", "Library", "System", "Volumes", "private",
  // Linux / FHS & Nix
  "home", "root", "tmp", "var", "etc", "opt", "usr",
  "bin", "sbin", "lib", "lib64", "dev", "proc", "sys", "run",
  "mnt", "media", "srv", "boot", "nix",
]);

const EXPLICIT_WIN_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const EXPLICIT_WIN_UNC_RE = /^\\\\[^\\]+\\[^\\]+/;
const EXPLICIT_POSIX_SHELL_NOISE_RE = /["'|;&<>`]|(?:\s(?:&&|\|\||->|=>|=|-{1,2}[A-Za-z])\s?)/;
const EXPLICIT_REGEX_LITERAL_RE = /^\/(?:[^/\s]*[\\^$*+?()[\]{}|][^/\s]*)\/[gimsuvy]*$/;
// HTTP/router syntax markers: query string (`?a=1`), `:param` segment, `{param}` segment, or `*` wildcard segment.
const EXPLICIT_ROUTE_SYNTAX_RE =
  /\?|(?:^|\/)(?::[A-Za-z_][A-Za-z0-9_-]*|\{[^/\s{}]+\}|\*[^/\s]*)(?:\/|$)/;
const EXPLICIT_API_ROOT_RE = /^(?:api|v\d+(?:\.\d+)?)$/i;

function hasKnownFileBasename(base: string): boolean {
  if (KNOWN_BARE_FILENAMES.has(base)) return true;
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) return false;
  const ext = base.slice(dotIdx + 1).toLowerCase();
  return KNOWN_CODE_EXTENSIONS.has(ext);
}

export interface CodePathRef {
  raw: string;
  path: string;
  startLine?: number;
  endLine?: number;
  isDir?: boolean;
}

function isExplicitLocalPathText(s: string, fromFileURI: boolean): boolean {
  if (fromFileURI) return true;
  if (s.startsWith("~/") || s.startsWith("~\\")) return true;
  if (EXPLICIT_WIN_DRIVE_RE.test(s) || EXPLICIT_WIN_UNC_RE.test(s)) return true;
  // POSIX absolute path (excluding `//comment`, `/* comment */`, and bare `/`).
  if (s.startsWith("/") && !s.startsWith("//") && !s.startsWith("/*") && s.length > 1) {
    return true;
  }
  return false;
}

function stripCodePathLineSuffix(rawPath: string): {
  path: string;
  startLine?: number;
  endLine?: number;
} | null {
  let s = rawPath;
  let startLine: number | undefined;
  let endLine: number | undefined;

  // Extract #L12, #L12-L34, #L12C5, or #L12:5
  const hashIdx = s.indexOf("#");
  if (hashIdx > 0) {
    const frag = s.slice(hashIdx + 1);
    const fm = frag.match(/^L?(\d+)(?:[Cc:]\d+)?(?:-L?(\d+)(?:[Cc:]\d+)?)?$/i);
    if (!fm) return null;
    startLine = Number(fm[1]);
    if (fm[2]) endLine = Number(fm[2]);
    s = s.slice(0, hashIdx);
  }

  // Extract trailing :line, :Lline, :start-end, :Lstart-Lend, or :line:col (without breaking Windows drive letters like C:\foo).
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
  return { path: s, startLine, endLine };
}

function validateExplicitLocalCodePath(
  raw: string,
  s: string,
  trimmedPath: string,
  fromFileURI: boolean,
  trailingSlash: boolean,
  startLine?: number,
  endLine?: number,
): CodePathRef | null {
  if (EXPLICIT_POSIX_SHELL_NOISE_RE.test(s) || EXPLICIT_REGEX_LITERAL_RE.test(s)) {
    return null;
  }
  const base = trimmedPath.split(/[\\/]/).pop() ?? "";
  if (!base || base === "." || base === "..") return null;

  if (!fromFileURI && s.startsWith("/")) {
    if (EXPLICIT_ROUTE_SYNTAX_RE.test(s)) return null;
    const segments = trimmedPath.split("/").filter(Boolean);
    const firstSeg = segments[0] ?? "";
    if (EXPLICIT_API_ROOT_RE.test(firstSeg)) return null;
    if (KNOWN_POSIX_ROOT_DIRS.has(firstSeg)) {
      if (!trailingSlash && segments.length < 2) return null;
    } else {
      if (trailingSlash || segments.length < 2) return null;
      const hasLineRef = startLine !== undefined;
      if (!hasKnownFileBasename(base) && !(hasLineRef && !/\s/.test(s))) return null;
    }
  }

  return { raw, path: s, startLine, endLine, isDir: trailingSlash || undefined };
}

/**
 * Detects whether an inline `code` span looks like a clickable workspace or local file reference
 * (e.g. `internal/engine/engine.go:142`, `DESIGN.md`, `/abs/path/My Video.mp4`, `/Users/me/Docs/`).
 */
export function parseCodePathRef(rawText: string): CodePathRef | null {
  const raw = rawText.trim();
  if (!raw || raw.length > 512) return null;
  if (/[\r\n\t]/.test(raw)) return null;
  if (raw.includes("://") && !raw.startsWith("file://")) return null;
  if (raw.startsWith("-") || raw.startsWith("@") || raw.startsWith("$") || raw.startsWith("#")) {
    return null;
  }

  const fromFileURI = raw.startsWith("file://");
  const stripped = stripCodePathLineSuffix(fromFileURI ? raw.slice("file://".length) : raw);
  if (!stripped) return null;

  const { path: s, startLine, endLine } = stripped;
  const trailingSlash = s.endsWith("/") || s.endsWith("\\");
  const trimmedPath = trailingSlash ? s.replace(/[\\/]+$/, "") : s;
  if (!trimmedPath || trimmedPath === "~" || /^[A-Za-z]:$/.test(trimmedPath)) return null;

  if (isExplicitLocalPathText(s, fromFileURI)) {
    return validateExplicitLocalCodePath(
      raw, s, trimmedPath, fromFileURI, trailingSlash, startLine, endLine,
    );
  }

  if (/\s/.test(raw)) return null;
  if (/^v?\d+(\.\d+)+$/i.test(trimmedPath)) return null;

  const base = trimmedPath.split(/[\\/]/).pop() ?? trimmedPath;
  const hasSlash = trimmedPath.includes("/") || trimmedPath.includes("\\");

  if (trailingSlash) {
    if (!/^[A-Za-z0-9._\u4e00-\u9fff/-]+$/.test(s)) return null;
    return { raw, path: s, isDir: true };
  }

  if (KNOWN_BARE_FILENAMES.has(base)) {
    return { raw, path: s, startLine, endLine };
  }

  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) return null;
  const ext = base.slice(dotIdx + 1).toLowerCase();
  if (!KNOWN_CODE_EXTENSIONS.has(ext)) return null;
  if (!hasSlash && base.split(".").length > 3) return null;

  return { raw, path: s, startLine, endLine };
}
