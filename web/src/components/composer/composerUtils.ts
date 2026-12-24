export { CLOWDER_FILE_REF_MIME, extractDroppedFiles } from "../../lib/composerDrag";

export const MAX_ATTACHMENTS_PER_MSG = 16;
export const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;
export const LONG_PASTE_LINE_THRESHOLD = 150;
export const LONG_PASTE_CHAR_THRESHOLD = 8000;

export const isMacPlatform =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
export const queueModifierLabel = isMacPlatform ? "⌘" : "Ctrl";
export const queueShortcutLabel = isMacPlatform ? "⌘↵" : "Ctrl+↵";

export function formatSizeShort(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function makeLocalId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function normalizePastedFile(file: File): File {
  const rawName = (file.name || "").trim();
  const isGenericImage =
    file.type.startsWith("image/") &&
    (!rawName ||
      rawName === "image.png" ||
      rawName === "image.jpg" ||
      rawName === "image.jpeg" ||
      rawName === "blob");
  if (!isGenericImage) return file;

  const now = new Date();
  const pad = (v: number) => String(v).padStart(2, "0");
  const stamp = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const ext =
    file.type === "image/jpeg"
      ? ".jpg"
      : file.type === "image/webp"
        ? ".webp"
        : file.type === "image/gif"
          ? ".gif"
          : ".png";
  return new File([file], `screenshot-${stamp}${ext}`, {
    type: file.type || "image/png",
    lastModified: file.lastModified || Date.now(),
  });
}

export function getModeTags(L: <T>(zh: T, en: T) => T) {
  return [
    {
      tag: "critique",
      label: L("尖锐审校", "Sharp critique"),
      sub: L("直指漏洞与反例", "Spot flaws and counterexamples"),
    },
    {
      tag: "ideate",
      label: L("并行发散", "Parallel ideate"),
      sub: L("多成员同时出思路", "Multiple members brainstorm in parallel"),
    },
    {
      tag: "execute",
      label: L("串行执行", "Serial execute"),
      sub: L("按顺序逐步推进", "Step through sequentially"),
    },
  ];
}
