import {
  File,
  FileCode2,
  FileImage,
  FileJson,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  FileVideo,
} from "lucide-react";

interface FileTypeIconProps {
  name: string;
  size?: number;
  className?: string;
}

const CODE_EXTS = new Set([
  "go",
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "rs",
  "rb",
  "java",
  "kt",
  "swift",
  "c",
  "h",
  "cc",
  "cpp",
  "hpp",
  "cs",
  "css",
  "scss",
  "less",
  "html",
  "htm",
  "vue",
  "svelte",
  "sql",
  "proto",
  "graphql",
  "php",
  "lua",
]);

const CONFIG_EXTS = new Set(["json", "jsonc", "yaml", "yml", "toml", "xml", "ini", "env"]);
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "ico", "bmp"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v", "ogv"]);
const SHELL_EXTS = new Set(["sh", "bash", "zsh", "fish", "ps1", "bat", "cmd"]);
const TABLE_EXTS = new Set(["csv", "tsv", "xlsx", "xls"]);

export function FileTypeIcon({ name, size = 15, className = "tree-file-ico" }: FileTypeIconProps) {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const ext = dot > 0 ? lower.slice(dot + 1) : "";

  if (ext === "md" || ext === "mdx" || ext === "markdown") {
    return (
      <FileText
        size={size}
        strokeWidth={1.8}
        className={`${className} is-md`}
        aria-hidden="true"
      />
    );
  }
  if (IMAGE_EXTS.has(ext)) {
    return (
      <FileImage
        size={size}
        strokeWidth={1.7}
        className={`${className} is-img`}
        aria-hidden="true"
      />
    );
  }
  if (VIDEO_EXTS.has(ext)) {
    return <FileVideo size={size} strokeWidth={1.7} className={`${className} is-img`} aria-hidden="true" />;
  }
  if (CONFIG_EXTS.has(ext)) {
    return (
      <FileJson
        size={size}
        strokeWidth={1.7}
        className={`${className} is-config`}
        aria-hidden="true"
      />
    );
  }
  if (SHELL_EXTS.has(ext)) {
    return (
      <FileTerminal
        size={size}
        strokeWidth={1.7}
        className={`${className} is-shell`}
        aria-hidden="true"
      />
    );
  }
  if (TABLE_EXTS.has(ext)) {
    return (
      <FileSpreadsheet
        size={size}
        strokeWidth={1.7}
        className={`${className} is-shell`}
        aria-hidden="true"
      />
    );
  }
  if (CODE_EXTS.has(ext)) {
    return (
      <FileCode2
        size={size}
        strokeWidth={1.7}
        className={`${className} is-code`}
        aria-hidden="true"
      />
    );
  }

  return <File size={size} strokeWidth={1.7} className={className} aria-hidden="true" />;
}
