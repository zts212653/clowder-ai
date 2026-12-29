import { ApiError } from "./api/client.ts";
import { downloadBlobFile } from "./desktopDownload.ts";
import { relayClient } from "./relayClient.ts";
import { responseToBlob } from "./relayLanStream.ts";
import { tr } from "./i18n.ts";

export function galleryZipName(name: string) {
  return name.replace(/\.[^.]+$/, "") + ".zip";
}

export async function saveRelayWork(path: string, name: string, hostId?: string, busyRef = { current: false }) {
  if (busyRef.current) return;
  busyRef.current = true;
  try {
    await downloadRelayFile(path, name, hostId);
  } finally {
    busyRef.current = false;
  }
}

async function downloadRelayFile(path: string, name: string, hostId?: string) {
  const response = await relayClient.request(path, { method: "GET", stream: true }, hostId);
  if (!response.ok) throw new ApiError(response.status, await response.text() || "HTTP " + response.status);
  await downloadBlobFile(responseToBlob(response), name);
}

export function canSaveSource(src: string, origin: string) {
  if (/^data:image\//i.test(src)) return true;
  try {
    const url = new URL(src, origin);
    return url.origin === origin && !url.pathname.startsWith("/api/v1/works/");
  } catch {
    return false;
  }
}

export function previewFileName(input: string, mime: string) {
  const name = input.split(/[\\/]/).pop()?.trim() || tr("图片", "Image");
  if (mime === "text/html") return /\.html?$/i.test(name) ? name : name + ".html";
  const ext = /^image\/(png|jpeg|gif|webp|bmp|svg\+xml|avif)/i.exec(mime)?.[1];
  return ext && !/\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(name)
    ? name + "." + ext.split("+")[0] : name;
}

export function parsePublishErrorCode(text: string): string {
  try {
    const parsed = JSON.parse(text) as { code?: string };
    return typeof parsed?.code === "string" ? parsed.code : "";
  } catch {
    return "";
  }
}

export function publishError(status: number, text: string) {
  let reason = text.trim();
  let code = "";
  try {
    const parsed = JSON.parse(text) as { error?: string; code?: string };
    reason = parsed?.error || reason;
    code = typeof parsed?.code === "string" ? parsed.code : "";
  } catch {
    // Proxies can return plain text or an HTML error page.
  }
  if (code === "insufficient_storage" || status === 507) {
    return tr("磁盘空间不足，无法存为作品", "Not enough disk space to save work");
  }
  if (code === "not_found") {
    return tr("源文件不存在或已被移动", "Source file not found or moved");
  }
  if (code === "permission_denied") {
    return tr("没有权限读取该文件", "Permission denied reading source file");
  }
  if (code === "file_too_large") {
    return tr("文件超过作品库容量上限", "File exceeds the work library size limit");
  }
  return "HTTP " + status + (reason && !reason.startsWith("<") ? " " + reason.slice(0, 200) : "");
}
