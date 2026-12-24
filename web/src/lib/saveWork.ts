import { ApiError } from "./api/client.ts";
import { relayClient } from "./relayClient.ts";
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
  const response = await relayClient.request(path, { method: "GET" }, hostId);
  if (!response.ok) throw new ApiError(response.status, await response.text() || "HTTP " + response.status);
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([response.bytes.slice()]));
  link.download = name;
  link.hidden = true;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  }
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

export function publishError(status: number, text: string) {
  let reason = text.trim();
  try {
    reason = JSON.parse(text)?.error || reason;
  } catch {
    // Proxies can return plain text or an HTML error page.
  }
  return "HTTP " + status + (reason && !reason.startsWith("<") ? " " + reason.slice(0, 200) : "");
}
