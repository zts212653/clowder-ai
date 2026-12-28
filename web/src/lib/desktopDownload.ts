import { isAndroidApp, saveAndroidDownloadBlob } from "./androidBridge.ts";
import {
  revealDesktopDownload,
  saveDesktopDownloadBlob,
  saveDesktopDownloadFromBackend,
  supportsDesktopDownload,
  type DesktopDownloadSaveResult,
} from "./desktopBridge.ts";
import { tr } from "./i18n.ts";
import { relayClient } from "./relayClient.ts";
import { responseToBlob } from "./relayLanStream.ts";
import { toast } from "./toast.ts";

function extractSameOriginApiPath(href: string, currentOrigin?: string): string | null {
  const trimmed = href.trim();
  if (!trimmed || /\p{Cc}/u.test(trimmed)) return null;
  if (trimmed.startsWith("/api/v1/")) return trimmed;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return null;
  if (!currentOrigin) return null;
  try {
    const parsed = new URL(trimmed, currentOrigin);
    if (parsed.origin !== currentOrigin) return null;
    if (!parsed.pathname.startsWith("/api/v1/")) return null;
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

function triggerBrowserAnchorDownload(href: string, filename = ""): boolean {
  if (typeof document === "undefined") return false;
  const link = document.createElement("a");
  link.href = href;
  link.download = filename;
  link.rel = "noopener noreferrer";
  const body = document.body;
  if (body && typeof body.appendChild === "function" && typeof link.remove === "function") {
    link.hidden = true;
    body.appendChild(link);
    try {
      link.click();
    } finally {
      link.remove();
    }
    return true;
  }
  link.click();
  return true;
}

function presentDesktopDownloadResult(res: DesktopDownloadSaveResult, fallbackName?: string): boolean {
  if (res.busy) {
    toast.info(tr("请先完成当前保存对话框", "Finish the open save dialog first"), {
      id: "desktop-download-busy",
    });
    return false;
  }
  if (res.cancelled) {
    return false;
  }
  if (res.saved) {
    const label = res.fileName || fallbackName || tr("文件", "file");
    const token = res.revealToken;
    toast.success(tr(`已保存 ${label}`, `Saved ${label}`), {
      id: `desktop-download-saved:${res.path ?? label}`,
      detail: res.path,
      action: token
        ? {
            label: tr("打开所在文件夹", "Show in folder"),
            onClick: () => {
              void revealDesktopDownload(token).then((ok) => {
                if (!ok) {
                  toast.error(tr("无法打开所在文件夹", "Could not open containing folder"));
                }
              });
            },
          }
        : undefined,
    });
    return true;
  }
  toast.error(tr("下载失败", "Download failed"), {
    detail: res.error || tr("请稍后重试", "Please try again"),
  });
  return false;
}

/**
 * Downloads an in-memory Blob using the desktop native Save As dialog when running
 * inside Wails (where WKWebView silently drops `<a download>`), falling back to a
 * standard object-URL anchor click in regular browsers.
 */
export async function downloadBlobFile(blob: Blob, filename: string): Promise<boolean> {
  if (isAndroidApp()) {
    const res = await saveAndroidDownloadBlob(blob, filename);
    if (res.saved) {
      const label = filename.trim() || tr("文件", "file");
      toast.success(tr(`已保存 ${label}`, `Saved ${label}`), { detail: res.path });
      return true;
    }
    toast.error(tr("下载失败", "Download failed"), {
      detail: res.error || tr("请稍后重试", "Please try again"),
    });
    return false;
  }
  if (supportsDesktopDownload()) {
    const res = await saveDesktopDownloadBlob(blob, filename);
    return presentDesktopDownloadResult(res, filename);
  }
  if (typeof document === "undefined" || typeof URL === "undefined") return false;
  const objectUrl = URL.createObjectURL(blob);
  const ok = triggerBrowserAnchorDownload(objectUrl, filename);
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  return ok;
}

/**
 * Downloads a file referenced by href (local `/api/v1/...`, `blob:`, `data:`, or HTTP(S)).
 * On desktop, same-origin `/api/v1/...` routes stream directly from the local backend to
 * the user-chosen path without buffering large payloads in the webview; `blob:`/`data:`
 * URLs upload their Blob to the local desktop bridge.
 */
export async function downloadFileFromHref(href: string, suggestedName?: string): Promise<boolean> {
  const trimmed = href.trim();
  if (!trimmed || /\p{Cc}/u.test(trimmed)) return false;

  if (relayClient.isRemoteMode() && trimmed.startsWith("/api/v1/")) {
    try {
      const res = await relayClient.request(trimmed, { method: "GET", stream: true });
      if (!res.ok) {
        let detail = tr(`下载失败（HTTP ${res.status}）`, `Download failed (HTTP ${res.status})`);
        try {
          const parsed = JSON.parse(res.text()) as { error?: string };
          if (parsed?.error) detail = parsed.error;
        } catch {
          // keep fallback detail
        }
        toast.error(tr("下载失败", "Download failed"), { detail });
        return false;
      }
      return downloadBlobFile(responseToBlob(res), suggestedName ?? "");
    } catch (err) {
      const detail = err instanceof Error && err.message.trim()
        ? err.message.trim()
        : tr("无法读取要下载的文件", "Failed to read file for download");
      toast.error(tr("下载失败", "Download failed"), { detail });
      return false;
    }
  }

  if (!supportsDesktopDownload()) {
    return triggerBrowserAnchorDownload(trimmed, suggestedName ?? "");
  }

  const currentOrigin = typeof window !== "undefined" ? window.location?.origin : undefined;
  const apiPath = extractSameOriginApiPath(trimmed, currentOrigin);
  if (apiPath) {
    const res = await saveDesktopDownloadFromBackend(apiPath, suggestedName);
    return presentDesktopDownloadResult(res, suggestedName);
  }

  try {
    const response = await fetch(trimmed);
    if (!response.ok) {
      return presentDesktopDownloadResult(
        { error: tr(`下载失败（HTTP ${response.status}）`, `Download failed (HTTP ${response.status})`) },
        suggestedName,
      );
    }
    const blob = await response.blob();
    const res = await saveDesktopDownloadBlob(blob, suggestedName);
    return presentDesktopDownloadResult(res, suggestedName);
  } catch (err) {
    const detail = err instanceof Error && err.message.trim()
      ? err.message.trim()
      : tr("无法读取要下载的文件", "Failed to read file for download");
    return presentDesktopDownloadResult({ error: detail }, suggestedName);
  }
}

/** Intercepts an `<a download>` click when viewing a remote host so `/api/v1/` (or blob) downloads tunnel cleanly. */
export function interceptRemoteDownloadClick(
  e: { preventDefault: () => void },
  href: string,
  suggestedName?: string,
  apiOnly = true,
): boolean {
  if (!relayClient.isRemoteMode()) return false;
  if (apiOnly && !href.startsWith("/api/v1/")) return false;
  e.preventDefault();
  void downloadFileFromHref(href, suggestedName);
  return true;
}
